package pabumo;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.sqlite.SQLiteConfig;
import org.sqlite.SQLiteOpenMode;

import java.io.IOException;
import java.io.InputStream;
import java.nio.channels.FileChannel;
import java.nio.channels.OverlappingFileLockException;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.nio.file.attribute.BasicFileAttributes;
import java.nio.file.attribute.PosixFilePermissions;
import java.sql.*;
import java.time.Instant;
import java.util.*;

/** Local configuration and templates. FIX callbacks and replay never use this connection. */
final class SQLiteStore implements AutoCloseable {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final Set<String> CONFIG_SECRETS = Set.of("password", "tlsTrustStorePassword", "tlsKeyStorePassword");
    private static final byte[] HEADER = "SQLite format 3\0".getBytes(StandardCharsets.US_ASCII);
    private static final int SCHEMA_VERSION = 3;
    private final Path path;
    private final Connection connection;
    private final FileChannel lockChannel;
    private boolean closed;

    static final class Failure extends RuntimeException {
        final int code;
        Failure(int code, String message) { super(message); this.code = code; }
    }

    SQLiteStore(Path dataPath, ObjectNode initialConfig) throws IOException {
        this(prepare(dataPath), initialConfig);
    }

    private SQLiteStore(Prepared files, ObjectNode initialConfig) throws IOException {
        path = files.path();
        lockChannel = files.channel();
        boolean existing = files.existing();
        Connection opened = null;
        try {
            secureFiles();
            if (existing) {
                if (attributes(path) == null || Files.size(path) < 100) throw new IOException("Invalid existing SQLite database");
                try (InputStream input = Files.newInputStream(path, LinkOption.NOFOLLOW_LINKS)) {
                    if (!Arrays.equals(HEADER, input.readNBytes(HEADER.length))) throw new IOException("Invalid existing SQLite database");
                }
            } else {
                Files.createFile(path, PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")));
            }
            Class.forName("org.sqlite.JDBC");
            SQLiteConfig settings = new SQLiteConfig();
            settings.resetOpenMode(SQLiteOpenMode.CREATE);
            settings.setBusyTimeout(5000);
            settings.enforceForeignKeys(true);
            settings.setTransactionMode(SQLiteConfig.TransactionMode.IMMEDIATE);
            opened = DriverManager.getConnection("jdbc:sqlite:" + path, settings.toProperties());
            connection = opened;
            if (existing) validateExisting();
            else initialize(initialConfig);
            try (Statement statement = connection.createStatement()) {
                try (ResultSet rows = statement.executeQuery("PRAGMA journal_mode=DELETE")) {
                    if (!rows.next() || !"delete".equalsIgnoreCase(rows.getString(1)) || rows.next()) throw new IOException("Cannot normalize SQLite journal mode");
                }
                statement.execute("PRAGMA synchronous=FULL");
                statement.execute("PRAGMA foreign_keys=ON");
            }
            secureFiles();
        } catch (Exception e) {
            if (opened != null) try { opened.close(); } catch (SQLException closeFailure) { e.addSuppressed(closeFailure); }
            if (lockChannel != null) try { lockChannel.close(); } catch (IOException closeFailure) { e.addSuppressed(closeFailure); }
            throw new IOException("Cannot open local SQLite storage: " + storageReason(e), e);
        }
    }

    private record Prepared(Path path, boolean existing, FileChannel channel) { }

    private static Prepared prepare(Path dataPath) throws IOException {
        Path directory = dataPath.toAbsolutePath().normalize();
        privateDirectory(directory);
        Path lockFile = directory.resolve(".engine.lock");
        secure(lockFile);
        FileChannel channel = FileChannel.open(lockFile, Set.of(StandardOpenOption.CREATE, StandardOpenOption.WRITE, LinkOption.NOFOLLOW_LINKS), PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")));
        try {
            try {
                if (channel.tryLock() == null) throw new IOException("Engine data directory is already in use. Stop all engines using it first.");
            } catch (OverlappingFileLockException busy) {
                throw new IOException("Engine data directory is already in use. Stop all engines using it first.", busy);
            }
            Path canonical = directory.resolve("pabumo.db");
            boolean current = attributes(canonical) != null;
            if (!current) {
                requireNoSidecars(canonical);
                try (var children = Files.list(directory)) {
                    if (children.anyMatch(child -> !child.equals(lockFile))) throw new IOException("Engine data directory contains files but pabumo.db is missing; use an empty directory or recover the database offline.");
                }
            }
            return new Prepared(canonical, current, channel);
        } catch (Exception failure) {
            try { channel.close(); } catch (IOException closeFailure) { failure.addSuppressed(closeFailure); }
            if (failure instanceof IOException io) throw io;
            throw new IOException("Cannot prepare local SQLite storage", failure);
        }
    }

    private static BasicFileAttributes attributes(Path file) throws IOException {
        try {
            BasicFileAttributes result = Files.readAttributes(file, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
            if (result.isSymbolicLink()) throw new IOException("Engine storage cannot be a symbolic link");
            return result;
        } catch (NoSuchFileException absent) { return null; }
    }

    private static void privateDirectory(Path directory) throws IOException {
        BasicFileAttributes existing = attributes(directory);
        if (existing != null && !existing.isDirectory()) throw new IOException("Engine storage must be a directory");
        Files.createDirectories(directory, PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------")));
        Files.setPosixFilePermissions(directory, PosixFilePermissions.fromString("rwx------"));
    }

    private static void requireNoSidecars(Path database) throws IOException {
        for (String suffix : List.of("-journal", "-wal", "-shm")) {
            if (attributes(database.resolveSibling(database.getFileName() + suffix)) != null) throw new IOException("SQLite sidecars remain; stop all engines and recover the database offline.");
        }
    }

    private static String storageReason(Exception failure) {
        if (failure instanceof IOException) return failure.getMessage();
        return "database is invalid or unavailable";
    }

    private void validateExisting() throws IOException, SQLException {
        try (Statement statement = connection.createStatement(); ResultSet rows = statement.executeQuery("PRAGMA user_version")) {
            if (!rows.next()) throw new IOException("Unsupported SQLite schema version");
            if (rows.getInt(1) != SCHEMA_VERSION) throw new IOException("Unsupported SQLite schema version");
        }
        try (Statement statement = connection.createStatement(); ResultSet rows = statement.executeQuery("PRAGMA quick_check")) {
            if (!rows.next() || !"ok".equals(rows.getString(1)) || rows.next()) throw new IOException("Invalid existing SQLite database");
        }
        // Reading the expected columns also rejects a valid SQLite file with an unrelated schema.
        for (String sql : List.of(
            "SELECT id,payload FROM app_config LIMIT 0",
            "SELECT id,name,revision,created_at,updated_at FROM collections LIMIT 0",
            "SELECT id,collection_id,name,msg_type,revision,created_at,updated_at,message_json FROM saved_requests LIMIT 0")) {
            try (Statement statement = connection.createStatement(); ResultSet ignored = statement.executeQuery(sql)) { }
        }
        try (Statement statement = connection.createStatement(); ResultSet rows = statement.executeQuery("PRAGMA foreign_key_check")) {
            if (rows.next()) throw new IOException("Invalid existing SQLite relationships");
        }
        validateProfiles();
        try (Statement statement = connection.createStatement(); ResultSet rows = statement.executeQuery("SELECT variables_json FROM collections")) {
            while (rows.next()) storedVariables(rows.getString(1));
        }
    }

    private void initialize(ObjectNode initialConfig) throws SQLException, IOException {
        String payload = configurationPayload(initialConfig);
        connection.setAutoCommit(false);
        try (Statement statement = connection.createStatement()) {
            statement.execute("CREATE TABLE app_config (id INTEGER PRIMARY KEY CHECK(id=1),payload TEXT NOT NULL)");
            statement.execute("CREATE TABLE collections (id TEXT PRIMARY KEY,name TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>0),created_at TEXT NOT NULL,updated_at TEXT NOT NULL,variables_json TEXT NOT NULL DEFAULT '[]')");
            statement.execute("CREATE TABLE saved_requests (id TEXT PRIMARY KEY,collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,name TEXT NOT NULL,msg_type TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>0),created_at TEXT NOT NULL,updated_at TEXT NOT NULL,message_json TEXT NOT NULL)");
            statement.execute("CREATE INDEX saved_requests_collection ON saved_requests(collection_id)");
            statement.execute("CREATE TABLE config_profiles (id TEXT PRIMARY KEY,name TEXT NOT NULL COLLATE NOCASE UNIQUE,revision INTEGER NOT NULL CHECK(revision>0),created_at TEXT NOT NULL,updated_at TEXT NOT NULL,payload TEXT NOT NULL,legacy_store INTEGER NOT NULL CHECK(legacy_store IN(0,1)))");
            statement.execute("CREATE UNIQUE INDEX config_profiles_legacy_store ON config_profiles(legacy_store) WHERE legacy_store=1");
            statement.execute("CREATE TABLE config_profile_selection (id INTEGER PRIMARY KEY CHECK(id=1),profile_id TEXT NOT NULL REFERENCES config_profiles(id))");
            String id = UUID.randomUUID().toString();
            insertProfile(id, "Default", payload);
            try (PreparedStatement selected = connection.prepareStatement("INSERT INTO config_profile_selection(id,profile_id) VALUES(1,?)")) {
                selected.setString(1, id); selected.executeUpdate();
            }
            writeConfiguration(payload);
            statement.execute("PRAGMA user_version=" + SCHEMA_VERSION);
            connection.commit();
        } catch (SQLException e) { connection.rollback(); throw e; }
        finally { connection.setAutoCommit(true); }
    }

    synchronized ObjectNode configuration() throws IOException {
        ensureOpen();
        try (PreparedStatement statement = connection.prepareStatement("SELECT payload FROM app_config WHERE id=1"); ResultSet rows = statement.executeQuery()) {
            if (!rows.next()) return null;
            return configurationPayload(rows.getString(1));
        } catch (SQLException e) { throw new IOException("Local configuration storage is unavailable", e); }
    }

    synchronized void saveConfiguration(ObjectNode config) throws IOException {
        String payload = configurationPayload(config);
        try {
            transaction(() -> {
                try (PreparedStatement statement = connection.prepareStatement("UPDATE config_profiles SET payload=?,revision=revision+1,updated_at=? WHERE id=?")) {
                    statement.setString(1, payload); statement.setString(2, Instant.now().toString()); statement.setString(3, activeProfileRows().path("id").asText());
                    if (statement.executeUpdate() != 1) throw fail(503, "Local configuration profiles are invalid");
                }
                writeConfiguration(payload);
                return null;
            });
        } catch (Failure e) { throw new IOException("Local configuration storage is unavailable", e); }
    }

    synchronized ObjectNode profiles() {
        return read(() -> {
            ObjectNode result = JSON.createObjectNode();
            ArrayNode profiles = result.putArray("profiles");
            try (Statement statement = connection.createStatement(); ResultSet rows = statement.executeQuery("SELECT id,name,revision,created_at,updated_at FROM config_profiles ORDER BY rowid")) {
                while (rows.next()) {
                    ObjectNode profile = JSON.createObjectNode().put("id", rows.getString("id")).put("name", rows.getString("name"));
                    timestamps(profile, rows);
                    profiles.add(profile);
                }
            }
            return result;
        });
    }

    synchronized ObjectNode profile(String id) { return read(() -> profileRows(id)); }

    synchronized ObjectNode activeProfile() { return read(this::activeProfileRows); }

    synchronized ObjectNode createProfile(String displayName, ObjectNode config) throws IOException {
        String name = name(JSON.getNodeFactory().textNode(displayName)), payload = configurationPayload(config);
        return transaction(() -> {
            if (count("config_profiles") >= 100) throw fail(409, "There are already 100 configuration profiles");
            uniqueProfileName(name, null);
            String id = UUID.randomUUID().toString();
            insertProfile(id, name, payload);
            selectProfile(id, payload);
            return profileRows(id);
        });
    }

    synchronized ObjectNode updateProfile(String id, long expectedRevision, String displayName, ObjectNode config) throws IOException {
        positiveRevision(expectedRevision);
        if (displayName == null && config == null) throw fail(400, "Provide a name or configuration to update");
        String name = displayName == null ? null : name(JSON.getNodeFactory().textNode(displayName));
        String payload = config == null ? null : configurationPayload(config);
        return transaction(() -> {
            ObjectNode current = profileRows(id);
            checkRevision(current.path("revision").asLong(), expectedRevision);
            String nextName = name == null ? current.path("name").asText() : name;
            String nextPayload = payload == null ? configurationPayload((ObjectNode) current.get("config")) : payload;
            uniqueProfileName(nextName, id);
            try (PreparedStatement statement = connection.prepareStatement("UPDATE config_profiles SET name=?,payload=?,revision=revision+1,updated_at=? WHERE id=? AND revision=?")) {
                statement.setString(1, nextName); statement.setString(2, nextPayload); statement.setString(3, Instant.now().toString()); statement.setString(4, id); statement.setLong(5, expectedRevision);
                if (statement.executeUpdate() != 1) throw fail(409, "Configuration changed; reload it before saving");
            }
            if (activeProfileRows().path("id").asText().equals(id)) writeConfiguration(nextPayload);
            return profileRows(id);
        });
    }

    synchronized ObjectNode activateProfile(String id, long expectedRevision) {
        positiveRevision(expectedRevision);
        return transaction(() -> {
            ObjectNode profile = profileRows(id);
            checkRevision(profile.path("revision").asLong(), expectedRevision);
            selectProfile(id, configurationPayload((ObjectNode) profile.get("config")));
            return profile;
        });
    }

    synchronized ObjectNode deleteProfile(String id, long expectedRevision) {
        positiveRevision(expectedRevision);
        return transaction(() -> {
            ObjectNode profile = profileRows(id);
            checkRevision(profile.path("revision").asLong(), expectedRevision);
            if (activeProfileRows().path("id").asText().equals(id)) throw fail(409, "Switch to another configuration before deleting the active profile");
            try (PreparedStatement statement = connection.prepareStatement("DELETE FROM config_profiles WHERE id=? AND revision=?")) {
                statement.setString(1, id); statement.setLong(2, expectedRevision);
                if (statement.executeUpdate() != 1) throw fail(409, "Configuration changed; reload it before deleting");
            }
            return activeProfileRows();
        });
    }

    private void validateProfiles() throws SQLException, IOException {
        try {
            if (count("config_profiles") < 1 || count("config_profiles") > 100 || count("config_profile_selection") != 1 || count("app_config") != 1) throw new IOException("Invalid existing configuration profiles");
            try (Statement statement = connection.createStatement(); ResultSet rows = statement.executeQuery("SELECT COUNT(*) FROM config_profiles WHERE legacy_store=1")) {
                if (!rows.next() || rows.getInt(1) > 1) throw new IOException("Invalid legacy configuration profile stores");
            }
            try (Statement statement = connection.createStatement(); ResultSet rows = statement.executeQuery("SELECT name FROM config_profiles GROUP BY name COLLATE NOCASE HAVING COUNT(*)>1")) {
                if (rows.next()) throw new IOException("Duplicate existing configuration profile names");
            }
            try (Statement statement = connection.createStatement(); ResultSet rows = statement.executeQuery("SELECT id,name,revision,created_at,updated_at,payload,legacy_store FROM config_profiles")) {
                while (rows.next()) profileRow(rows);
            }
            ObjectNode selected = activeProfileRows();
            if (!selected.get("config").equals(configuration())) throw new IOException("Invalid selected configuration profile");
        } catch (Failure | IllegalArgumentException e) { throw new IOException("Invalid existing configuration profiles", e); }
    }

    private ObjectNode profileRows(String id) throws SQLException, IOException {
        try (PreparedStatement statement = connection.prepareStatement("SELECT id,name,revision,created_at,updated_at,payload,legacy_store FROM config_profiles WHERE id=?")) {
            statement.setString(1, id);
            try (ResultSet rows = statement.executeQuery()) {
                if (!rows.next()) throw fail(404, "Configuration profile was not found");
                return profileRow(rows);
            }
        }
    }

    private static ObjectNode profileRow(ResultSet rows) throws SQLException, IOException {
        String id = rows.getString("id"), name = rows.getString("name");
        if (id == null || !UUID.fromString(id).toString().equals(id) || name == null || !name.equals(name(JSON.getNodeFactory().textNode(name))) || rows.getLong("revision") < 1) throw new IOException("Invalid saved configuration profile");
        Instant.parse(rows.getString("created_at")); Instant.parse(rows.getString("updated_at"));
        int legacy = rows.getInt("legacy_store");
        if (rows.wasNull() || (legacy != 0 && legacy != 1)) throw new IOException("Invalid saved configuration profile");
        ObjectNode result = JSON.createObjectNode().put("id", id).put("name", name).put("legacyStore", legacy == 1);
        timestamps(result, rows);
        result.set("config", configurationPayload(rows.getString("payload")));
        return result;
    }

    private ObjectNode activeProfileRows() throws SQLException, IOException {
        try (Statement statement = connection.createStatement(); ResultSet rows = statement.executeQuery("SELECT profile_id FROM config_profile_selection WHERE id=1")) {
            if (!rows.next()) throw fail(503, "The selected configuration profile is invalid");
            return profileRows(rows.getString(1));
        }
    }

    private void insertProfile(String id, String name, String payload) throws SQLException {
        String now = Instant.now().toString();
        try (PreparedStatement statement = connection.prepareStatement("INSERT INTO config_profiles(id,name,revision,created_at,updated_at,payload,legacy_store) VALUES(?,?,1,?,?,?,?)")) {
            statement.setString(1, id); statement.setString(2, name); statement.setString(3, now); statement.setString(4, now); statement.setString(5, payload); statement.setInt(6, 0);
            statement.executeUpdate();
        }
    }

    private void selectProfile(String id, String payload) throws SQLException {
        try (PreparedStatement statement = connection.prepareStatement("UPDATE config_profile_selection SET profile_id=? WHERE id=1")) {
            statement.setString(1, id);
            if (statement.executeUpdate() != 1) throw fail(503, "The selected configuration profile is invalid");
        }
        writeConfiguration(payload);
    }

    private void uniqueProfileName(String name, String exceptId) throws SQLException {
        try (PreparedStatement statement = connection.prepareStatement("SELECT id FROM config_profiles WHERE name=? COLLATE NOCASE")) {
            statement.setString(1, name);
            try (ResultSet rows = statement.executeQuery()) {
                if (rows.next() && !Objects.equals(rows.getString(1), exceptId)) throw fail(409, "A configuration with this name already exists");
            }
        }
    }

    private void writeConfiguration(String payload) throws SQLException {
        try (PreparedStatement statement = connection.prepareStatement("INSERT INTO app_config(id,payload) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload")) {
            statement.setString(1, payload); statement.executeUpdate();
        }
    }

    private static ObjectNode configurationPayload(String payload) throws IOException {
        if (payload == null || payload.length() > 65_536) throw new IOException("Invalid saved configuration");
        JsonNode value = JSON.readTree(payload);
        if (value == null || !value.isObject()) throw new IOException("Invalid saved configuration");
        ObjectNode result = (ObjectNode) value;
        for (String secret : CONFIG_SECRETS) if (result.has(secret)) throw new IOException("Invalid secret field in saved configuration");
        return result;
    }

    private static String configurationPayload(ObjectNode config) throws IOException {
        // Strip before serialization and binding, so credentials never enter a database page or journal.
        ObjectNode safe = config.deepCopy();
        CONFIG_SECRETS.forEach(safe::remove);
        String payload = JSON.writeValueAsString(safe);
        if (payload.length() > 65_536) throw fail(400, "Configuration is too large");
        return payload;
    }

    private static void positiveRevision(long revision) { if (revision < 1) throw fail(400, "expectedRevision must be a positive integer"); }

    synchronized ObjectNode library() {
        return read(this::libraryRows);
    }

    synchronized ObjectNode savedRequest(String id) {
        return read(() -> requestRows(id));
    }

    synchronized ObjectNode exportCollections(String id) {
        return transaction(() -> {
            if (id != null) collectionRevision(id);
            ObjectNode document = JSON.createObjectNode().put("format", "pabumo-collections").put("version", 2);
            ArrayNode exported = document.putArray("collections");
            for (JsonNode collection : libraryRows().path("collections")) {
                if (id != null && !id.equals(collection.path("id").asText())) continue;
                ObjectNode output = exported.addObject().put("name", collection.path("name").asText());
                output.set("variables", collection.get("variables"));
                ArrayNode requests = output.putArray("requests");
                for (JsonNode summary : collection.path("requests")) {
                    ObjectNode request = requestRows(summary.path("id").asText());
                    requests.addObject().put("name", request.path("name").asText()).set("message", request.get("message"));
                }
            }
            return document;
        });
    }

    synchronized ObjectNode importCollections(ObjectNode input) {
        only(input, Set.of("format", "version", "collections"));
        if (!input.path("format").isTextual() || !input.path("format").asText().equals("pabumo-collections") || !input.path("version").isIntegralNumber() || !input.path("version").canConvertToInt() || input.path("version").asInt() != 2) throw fail(400, "Unsupported collection format or version");
        JsonNode collections = input.get("collections");
        if (collections == null || !collections.isArray()) throw fail(400, "collections must be an array");
        if (collections.size() > 100) throw fail(409, "The library supports at most 100 collections");
        ArrayNode validated = JSON.createArrayNode();
        int requests = 0;
        for (JsonNode item : collections) {
            if (!item.isObject()) throw fail(400, "Collection must be an object");
            only((ObjectNode) item, Set.of("name", "variables", "requests"));
            ObjectNode collection = validated.addObject().put("name", importName(item.get("name")));
            collection.set("variables", variables(item.get("variables")));
            JsonNode children = item.get("requests");
            if (children == null || !children.isArray()) throw fail(400, "requests must be an array");
            requests += children.size();
            if (requests > 1000) throw fail(409, "The library supports at most 1000 requests");
            ArrayNode drafts = collection.putArray("requests");
            for (JsonNode child : children) {
                if (!child.isObject()) throw fail(400, "Request must be an object");
                only((ObjectNode) child, Set.of("name", "message"));
                ObjectNode request = JSON.createObjectNode().put("name", importName(child.get("name")));
                request.set("message", draft(child.get("message")));
                try { if (JSON.writeValueAsBytes(child).length > 65_536 || JSON.writeValueAsBytes(request).length > 65_536) throw fail(413, "Imported request exceeds 64 KiB"); }
                catch (com.fasterxml.jackson.core.JsonProcessingException e) { throw fail(400, "Invalid imported request"); }
                drafts.add(request);
            }
        }
        final int requestCount = requests;
        return transaction(() -> {
            if (count("collections") + validated.size() > 100) throw fail(409, "The library supports at most 100 collections");
            if (count("saved_requests") + requestCount > 1000) throw fail(409, "The library supports at most 1000 requests");
            String now = Instant.now().toString();
            for (JsonNode collection : validated) {
                String collectionId = insertCollection(collection.path("name").asText(), collection.get("variables"), now);
                for (JsonNode request : collection.path("requests")) insertRequest(collectionId, request.path("name").asText(), (ObjectNode) request.get("message"), now);
            }
            ObjectNode result = mutation(null);
            result.putObject("imported").put("collections", validated.size()).put("requests", requestCount);
            return result;
        });
    }

    synchronized ObjectNode createCollection(ObjectNode input) {
        only(input, Set.of("name"));
        String name = name(input.get("name"));
        return transaction(() -> {
            if (count("collections") >= 100) throw fail(409, "The library already has 100 collections");
            String id = insertCollection(name, JSON.createArrayNode(), Instant.now().toString());
            ObjectNode library = libraryRows();
            ObjectNode result = JSON.createObjectNode();
            result.set("library", library);
            for (JsonNode item : library.path("collections")) if (item.path("id").asText().equals(id)) result.set("collection", item.deepCopy());
            return result;
        });
    }

    synchronized ObjectNode updateCollection(String id, ObjectNode input) {
        only(input, Set.of("name", "variables", "expectedRevision"));
        if (!input.has("name") && !input.has("variables")) throw fail(400, "Provide a name or variables to update");
        String name = input.has("name") ? name(input.get("name")) : null;
        ArrayNode variables = input.has("variables") ? variables(input.get("variables")) : null;
        long revision = revision(input);
        return transaction(() -> {
            checkRevision(collectionRevision(id), revision);
            try (PreparedStatement statement = connection.prepareStatement("UPDATE collections SET name=COALESCE(?,name),variables_json=COALESCE(?,variables_json),revision=revision+1,updated_at=? WHERE id=? AND revision=?")) {
                statement.setString(1, name); statement.setString(2, variables == null ? null : JSON.writeValueAsString(variables)); statement.setString(3, Instant.now().toString()); statement.setString(4, id); statement.setLong(5, revision);
                if (statement.executeUpdate() != 1) throw fail(409, "Collection changed; reload it before saving");
            }
            return mutation(null);
        });
    }

    synchronized ObjectNode deleteCollection(String id, ObjectNode input) {
        only(input, Set.of("expectedRevision"));
        long revision = revision(input);
        return transaction(() -> {
            checkRevision(collectionRevision(id), revision);
            try (PreparedStatement statement = connection.prepareStatement("DELETE FROM collections WHERE id=? AND revision=?")) {
                statement.setString(1, id); statement.setLong(2, revision);
                if (statement.executeUpdate() != 1) throw fail(409, "Collection changed; reload it before deleting");
            }
            return mutation(null);
        });
    }

    synchronized ObjectNode createRequest(ObjectNode input) {
        only(input, Set.of("name", "collectionId", "message"));
        String name = name(input.get("name")), collectionId = collectionId(input.get("collectionId"));
        ObjectNode message = draft(input.get("message"));
        return transaction(() -> {
            collectionRevision(collectionId);
            if (count("saved_requests") >= 1000) throw fail(409, "The library already has 1000 requests");
            String now = Instant.now().toString(), id = insertRequest(collectionId, name, message, now);
            bumpCollection(collectionId, now);
            return mutation(requestRows(id));
        });
    }

    synchronized ObjectNode updateRequest(String id, ObjectNode input) {
        only(input, Set.of("name", "collectionId", "message", "expectedRevision"));
        long revision = revision(input);
        String name = input.has("name") ? name(input.get("name")) : null;
        String collectionId = input.has("collectionId") ? collectionId(input.get("collectionId")) : null;
        ObjectNode message = input.has("message") ? draft(input.get("message")) : null;
        return transaction(() -> {
            ObjectNode current = requestRows(id);
            checkRevision(current.path("revision").asLong(), revision);
            String nextName = name == null ? current.path("name").asText() : name;
            String oldCollection = current.path("collectionId").asText(), nextCollection = collectionId == null ? oldCollection : collectionId;
            ObjectNode nextMessage = message == null ? (ObjectNode) current.get("message") : message;
            collectionRevision(nextCollection);
            String now = Instant.now().toString();
            try (PreparedStatement statement = connection.prepareStatement("UPDATE saved_requests SET name=?,collection_id=?,msg_type=?,message_json=?,revision=revision+1,updated_at=? WHERE id=? AND revision=?")) {
                statement.setString(1, nextName); statement.setString(2, nextCollection); statement.setString(3, nextMessage.path("msgType").asText());
                statement.setString(4, JSON.writeValueAsString(nextMessage)); statement.setString(5, now); statement.setString(6, id); statement.setLong(7, revision);
                if (statement.executeUpdate() != 1) throw fail(409, "Request changed; reload it before saving");
            }
            bumpCollection(oldCollection, now);
            if (!oldCollection.equals(nextCollection)) bumpCollection(nextCollection, now);
            return mutation(requestRows(id));
        });
    }

    synchronized ObjectNode deleteRequest(String id, ObjectNode input) {
        only(input, Set.of("expectedRevision"));
        long revision = revision(input);
        return transaction(() -> {
            ObjectNode current = requestRows(id);
            checkRevision(current.path("revision").asLong(), revision);
            try (PreparedStatement statement = connection.prepareStatement("DELETE FROM saved_requests WHERE id=? AND revision=?")) {
                statement.setString(1, id); statement.setLong(2, revision);
                if (statement.executeUpdate() != 1) throw fail(409, "Request changed; reload it before deleting");
            }
            bumpCollection(current.path("collectionId").asText(), Instant.now().toString());
            return mutation(null);
        });
    }

    private String insertCollection(String name, JsonNode variables, String now) throws SQLException {
        String id = UUID.randomUUID().toString();
        try (PreparedStatement statement = connection.prepareStatement("INSERT INTO collections(id,name,revision,created_at,updated_at,variables_json) VALUES(?,?,1,?,?,?)")) {
            statement.setString(1, id); statement.setString(2, name); statement.setString(3, now); statement.setString(4, now); statement.setString(5, variables.toString());
            statement.executeUpdate();
        }
        return id;
    }

    private String insertRequest(String collectionId, String name, ObjectNode message, String now) throws Exception {
        String id = UUID.randomUUID().toString();
        try (PreparedStatement statement = connection.prepareStatement("INSERT INTO saved_requests(id,collection_id,name,msg_type,revision,created_at,updated_at,message_json) VALUES(?,?,?,?,1,?,?,?)")) {
            statement.setString(1, id); statement.setString(2, collectionId); statement.setString(3, name); statement.setString(4, message.path("msgType").asText());
            statement.setString(5, now); statement.setString(6, now); statement.setString(7, JSON.writeValueAsString(message));
            statement.executeUpdate();
        }
        return id;
    }

    private ObjectNode libraryRows() throws SQLException {
        ObjectNode library = JSON.createObjectNode();
        ArrayNode collections = library.putArray("collections");
        Map<String, ArrayNode> children = new HashMap<>();
        try (PreparedStatement statement = connection.prepareStatement("SELECT id,name,revision,created_at,updated_at,variables_json FROM collections ORDER BY rowid"); ResultSet rows = statement.executeQuery()) {
            while (rows.next()) {
                ObjectNode collection = JSON.createObjectNode().put("id", rows.getString("id")).put("name", rows.getString("name"));
                timestamps(collection, rows);
                collection.set("variables", storedVariables(rows.getString("variables_json")));
                children.put(rows.getString("id"), collection.putArray("requests"));
                collections.add(collection);
            }
        }
        try (PreparedStatement statement = connection.prepareStatement("SELECT id,collection_id,name,msg_type,revision,created_at,updated_at FROM saved_requests ORDER BY rowid"); ResultSet rows = statement.executeQuery()) {
            while (rows.next()) {
                ArrayNode requests = children.get(rows.getString("collection_id"));
                if (requests == null) throw fail(503, "Local library storage is invalid");
                requests.add(requestSummary(rows));
            }
        }
        return library;
    }

    private ObjectNode requestRows(String id) throws SQLException, IOException {
        try (PreparedStatement statement = connection.prepareStatement("SELECT id,collection_id,name,msg_type,revision,created_at,updated_at,message_json FROM saved_requests WHERE id=?")) {
            statement.setString(1, id);
            try (ResultSet rows = statement.executeQuery()) {
                if (!rows.next()) throw fail(404, "Saved request was not found");
                String payload = rows.getString("message_json");
                if (payload.length() > 65_536) throw fail(503, "Local library storage is invalid");
                JsonNode parsed = JSON.readTree(payload);
                if (parsed == null || !parsed.isObject()) throw fail(503, "Local library storage is invalid");
                ObjectNode message;
                try { message = FixDictionary.INSTANCE.draft((ObjectNode) parsed); }
                catch (IllegalArgumentException e) { throw fail(503, "Local library storage is invalid"); }
                if (!message.path("msgType").asText().equals(rows.getString("msg_type"))) throw fail(503, "Local library storage is invalid");
                ObjectNode result = requestSummary(rows);
                result.set("message", message);
                return result;
            }
        }
    }

    private static ObjectNode requestSummary(ResultSet rows) throws SQLException {
        ObjectNode result = JSON.createObjectNode().put("id", rows.getString("id")).put("collectionId", rows.getString("collection_id")).put("name", rows.getString("name")).put("msgType", rows.getString("msg_type"));
        timestamps(result, rows);
        return result;
    }

    private static void timestamps(ObjectNode result, ResultSet rows) throws SQLException {
        result.put("revision", rows.getLong("revision")).put("createdAt", rows.getString("created_at")).put("updatedAt", rows.getString("updated_at"));
    }

    private ObjectNode mutation(ObjectNode request) throws SQLException {
        ObjectNode result = JSON.createObjectNode();
        result.set("library", libraryRows());
        if (request != null) result.set("savedRequest", request);
        return result;
    }

    private long collectionRevision(String id) throws SQLException {
        try (PreparedStatement statement = connection.prepareStatement("SELECT revision FROM collections WHERE id=?")) {
            statement.setString(1, id);
            try (ResultSet rows = statement.executeQuery()) {
                if (!rows.next()) throw fail(404, "Collection was not found");
                return rows.getLong(1);
            }
        }
    }

    private void bumpCollection(String id, String now) throws SQLException {
        try (PreparedStatement statement = connection.prepareStatement("UPDATE collections SET revision=revision+1,updated_at=? WHERE id=?")) {
            statement.setString(1, now); statement.setString(2, id);
            if (statement.executeUpdate() != 1) throw fail(404, "Collection was not found");
        }
    }

    private int count(String table) throws SQLException {
        // Only constant table names reach this helper.
        try (Statement statement = connection.createStatement(); ResultSet rows = statement.executeQuery("SELECT COUNT(*) FROM " + table)) { rows.next(); return rows.getInt(1); }
    }

    private static void only(ObjectNode input, Set<String> allowed) {
        input.fieldNames().forEachRemaining(key -> { if (!allowed.contains(key)) throw fail(400, "Unknown property: " + key); });
    }

    private static String name(JsonNode value) {
        if (value == null || !value.isTextual()) throw fail(400, "Name must be a string");
        String name = value.asText().trim();
        if (name.isEmpty() || name.length() > 120 || name.chars().anyMatch(Character::isISOControl)) throw fail(400, "Name must contain 1 to 120 characters without control characters");
        return name;
    }

    private static String importName(JsonNode value) {
        if (value == null || !value.isTextual()) throw fail(400, "Name must be a string");
        String name = value.asText();
        if (name.trim().isEmpty() || name.length() > 120 || name.chars().anyMatch(Character::isISOControl)) throw fail(400, "Name must contain 1 to 120 characters without control characters");
        return name;
    }

    private static String collectionId(JsonNode value) {
        if (value == null || !value.isTextual() || value.asText().isEmpty() || value.asText().length() > 128) throw fail(400, "collectionId must be a nonempty string");
        return value.asText();
    }

    private static long revision(ObjectNode input) {
        JsonNode value = input.get("expectedRevision");
        if (value == null || !value.isIntegralNumber() || !value.canConvertToLong() || value.asLong() < 1) throw fail(400, "expectedRevision must be a positive integer");
        return value.asLong();
    }

    private static void checkRevision(long current, long expected) {
        if (current != expected) throw fail(409, "Item changed; reload it before saving or deleting");
    }

    private static ObjectNode draft(JsonNode value) {
        if (value == null || !value.isObject()) throw fail(400, "Message must be an object");
        try { return FixDictionary.INSTANCE.draft((ObjectNode) value); }
        catch (IllegalArgumentException e) { throw fail(400, e.getMessage()); }
    }

    private static ArrayNode variables(JsonNode value) {
        if (value == null || !value.isArray() || value.size() > 100) throw fail(400, "variables must be an array with at most 100 entries");
        Set<String> names = new HashSet<>();
        for (JsonNode row : value) {
            if (!row.isObject()) throw fail(400, "Variable must be an object");
            only((ObjectNode) row, Set.of("name", "value"));
            if (!row.path("name").isTextual() || !row.path("name").asText().matches("[A-Za-z_][A-Za-z0-9_]{0,63}")) throw fail(400, "Variable name must be a 1 to 64 character identifier");
            if (!names.add(row.path("name").asText())) throw fail(400, "Variable names must be unique within a collection");
            if (!row.path("value").isTextual() || row.path("value").asText().length() > 4096 || row.path("value").asText().chars().anyMatch(c -> c < 32 || c > 126)) throw fail(400, "Variable value must contain at most 4096 printable ASCII characters");
        }
        return ((ArrayNode) value).deepCopy();
    }

    private static ArrayNode storedVariables(String payload) {
        try { return variables(JSON.readTree(payload)); }
        catch (Exception e) { throw fail(503, "Local library variables are invalid"); }
    }

    @FunctionalInterface private interface Operation<T> { T run() throws Exception; }

    private <T> T read(Operation<T> operation) {
        ensureOpen();
        try { return operation.run(); }
        catch (Failure e) { throw e; }
        catch (Exception e) { throw fail(503, "Local library storage is unavailable"); }
    }

    private <T> T transaction(Operation<T> operation) {
        ensureOpen();
        try {
            secureFiles();
            connection.setAutoCommit(false);
            T result = operation.run();
            connection.commit();
            return result;
        } catch (Exception e) {
            try { connection.rollback(); } catch (SQLException ignored) { }
            if (e instanceof Failure failure) throw failure;
            throw fail(503, "Local library storage is unavailable");
        } finally {
            try { connection.setAutoCommit(true); secureFiles(); }
            catch (SQLException | IOException e) { throw fail(503, "Local library storage is unavailable"); }
        }
    }

    private void ensureOpen() { if (closed) throw fail(503, "Local storage is closed"); }
    private static Failure fail(int code, String message) { return new Failure(code, message); }

    private void secureFiles() throws IOException {
        secure(path);
        for (String suffix : List.of("-journal", "-wal", "-shm")) {
            Path sidecar = path.resolveSibling(path.getFileName() + suffix);
            try { secure(sidecar); }
            catch (NoSuchFileException ignored) { /* SQLite can remove its journal between existence and chmod. */ }
        }
    }

    private static void secure(Path file) throws IOException {
        BasicFileAttributes existing = attributes(file);
        if (existing == null) return;
        if (!existing.isRegularFile()) throw new IOException("Storage must be a regular file");
        try { Files.setPosixFilePermissions(file, PosixFilePermissions.fromString("rw-------")); }
        catch (UnsupportedOperationException ignored) { }
    }

    @Override public synchronized void close() throws IOException {
        if (closed) return;
        try {
            connection.close();
            closed = true;
            try { secureFiles(); }
            finally { if (lockChannel != null) lockChannel.close(); }
        }
        catch (SQLException e) { throw new IOException("Cannot close local SQLite storage", e); }
    }
}
