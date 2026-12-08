package pabumo;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.apache.mina.core.filterchain.IoFilterAdapter;
import org.apache.mina.core.session.IoSession;
import quickfix.*;
import quickfix.mina.message.FIXProtocolCodecFactory;

import java.io.*;
import java.math.BigDecimal;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.nio.file.attribute.PosixFilePermissions;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.locks.ReentrantLock;

/** One local FIX 4.4 session, with a bounded HTTP/SSE view of actual engine activity. */
public final class FixEngineService implements AutoCloseable {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final int MAX_BODY = 65_536;
    private static final int MAX_IMPORT_BODY = 64 * 1024 * 1024;
    private static final int MAX_QUOTE_UPDATES = 1000;
    private static final int MAX_TRAFFIC_BYTES = 2 * 1024 * 1024;
    private static final int MAX_TRAFFIC_FIELDS = 4096;
    private static final int MAX_TRAFFIC_VALUE = 16 * 1024;
    private static final Set<String> SECRETS = Set.of("password", "tlsTrustStorePassword", "tlsKeyStorePassword");
    private static final Set<Integer> SECRET_TAGS = FixDictionary.SENSITIVE_TAGS;
    private static final Set<String> CONFIG_FIELDS = Set.of("host", "port", "senderCompId", "targetCompId", "senderSubId", "targetSubId", "onBehalfOfCompId", "username", "password", "heartbeatInterval", "tlsEnabled", "tlsTrustStorePath", "tlsTrustStorePassword", "tlsKeyStorePath", "tlsKeyStorePassword");
    private static final Set<String> CREDENTIAL_CONTEXT = Set.of("host", "port", "senderCompId", "targetCompId", "senderSubId", "targetSubId", "username", "tlsEnabled", "tlsTrustStorePath", "tlsKeyStorePath");
    private static final Set<String> TERMINAL = Set.of("quoted", "rejected", "closed", "failed", "accepted");
    private static final FixDictionary DICTIONARY = FixDictionary.INSTANCE;
    private final Path dataPath;
    private final SQLiteStore storage;
    private final Object stateLock = new Object();
    private final ReentrantLock lifecycle = new ReentrantLock();
    private final Set<ArrayBlockingQueue<Boolean>> subscribers = ConcurrentHashMap.newKeySet();
    private record TrafficEvent(ObjectNode value, int bytes) { }
    private final ArrayDeque<TrafficEvent> traffic = new ArrayDeque<>();
    private int trafficBytes;
    private final LinkedHashMap<String, RequestState> requests = new LinkedHashMap<>();
    private final AtomicLong eventIds = new AtomicLong();
    private final ExecutorService httpExecutor = Executors.newVirtualThreadPerTaskExecutor();
    private ObjectNode config;
    private ObjectNode activeProfile;
    private final Map<String, ObjectNode> profileSecrets = new HashMap<>();
    private ObjectNode status;
    private volatile Connector connector;
    private volatile SessionID sessionID;
    private volatile HttpServer http;
    private volatile boolean closed;
    private volatile long generation;
    private long connection;

    private static final class RequestState {
        final ObjectNode value;
        final long connection;
        final Set<String> seenQuoteIds = new HashSet<>();
        RequestState(ObjectNode value, long connection) { this.value = value; this.connection = connection; }
    }
    private static final class ApiException extends RuntimeException {
        final int code;
        ApiException(int code, String message) { super(message); this.code = code; }
    }

    public FixEngineService(Path dataPath) throws IOException {
        this.dataPath = dataPath.toAbsolutePath().normalize();
        privateDirectory(this.dataPath);
        storage = new SQLiteStore(this.dataPath, defaults());
        try {
            activeProfile = storage.activeProfile();
            config = profileConfig(activeProfile);
            for (JsonNode profile : storage.profiles().path("profiles")) profileConfig(storage.profile(profile.path("id").asText()));
        } catch (RuntimeException failure) {
            try { storage.close(); } catch (IOException closeFailure) { failure.addSuppressed(closeFailure); }
            throw new IOException("Cannot load Pabumo configuration", failure);
        }
        status = JSON.createObjectNode();
        status.put("running", false).put("loggedOn", false).put("state", "stopped").putNull("error");
        status.put("senderSequence", 1).put("targetSequence", 1).put("heartbeatInterval", config.path("heartbeatInterval").asInt());
        for (String key : List.of("lastInboundAt", "lastOutboundAt", "lastInboundHeartbeatAt", "lastOutboundHeartbeatAt", "probe")) status.putNull(key);
    }

    public void startHttp(int port) throws IOException {
        lifecycle.lock();
        try {
            if (closed) throw new IOException("Service closed");
            if (http != null) throw new IOException("HTTP server already started");
            HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 32);
            server.createContext("/api/", this::handleHttp);
            server.setExecutor(httpExecutor);
            server.start();
            http = server;
        } finally { lifecycle.unlock(); }
    }

    public int httpPort() { HttpServer server = http; return server == null ? -1 : server.getAddress().getPort(); }

    public ObjectNode snapshot() {
        ObjectNode result = JSON.createObjectNode();
        synchronized (stateLock) {
            result.set("config", sanitizedConfig(config));
            result.set("activeProfile", profileSummary(activeProfile));
            ObjectNode currentStatus = status.deepCopy();
            result.set("status", currentStatus);
            ArrayNode requestList = result.putArray("requests");
            List<RequestState> values = new ArrayList<>(requests.values());
            Collections.reverse(values);
            values.forEach(request -> requestList.add(request.value.deepCopy()));
            ArrayNode eventList = result.putArray("events");
            traffic.forEach(event -> eventList.add(event.value().deepCopy()));
        }
        // Reading the store outside stateLock avoids an inverse lock order with QFJ callbacks.
        Session session = currentSession();
        if (session != null) {
            try {
                ((ObjectNode) result.get("status")).put("senderSequence", session.getExpectedSenderNum()).put("targetSequence", session.getExpectedTargetNum());
            } catch (RuntimeException ignored) { /* A stop may close the store between reads. */ }
        }
        return result;
    }

    private void handleHttp(HttpExchange exchange) throws IOException {
        try {
            validateLocalRequest(exchange);
            String route = exchange.getRequestURI().getPath();
            String method = exchange.getRequestMethod();
            if (method.equals("GET")) {
                switch (route) {
                    case "/api/config" -> respond(exchange, 200, snapshot().get("config"));
                    case "/api/config-profiles" -> respond(exchange, 200, storage.profiles());
                    case "/api/session" -> respond(exchange, 200, snapshot());
                    case "/api/dictionary" -> respond(exchange, 200, DICTIONARY.catalog());
                    case "/api/events" -> stream(exchange);
                    case "/api/collections" -> respond(exchange, 200, storage.library());
                    case "/api/collections/export" -> respond(exchange, 200, storage.exportCollections(null));
                    default -> {
                        if (route.startsWith("/api/config-profiles/")) respond(exchange, 200, publicProfile(route.substring("/api/config-profiles/".length())));
                        else if (route.startsWith("/api/saved-requests/")) respond(exchange, 200, storage.savedRequest(route.substring("/api/saved-requests/".length())));
                        else if (route.startsWith("/api/collections/") && route.endsWith("/export")) respond(exchange, 200, storage.exportCollections(route.substring("/api/collections/".length(), route.length() - "/export".length())));
                        else throw new ApiException(404, "Unknown endpoint");
                    }
                }
                return;
            }
            if (!Set.of("POST", "PUT", "DELETE").contains(method)) throw new ApiException(405, "Method not allowed");
            ObjectNode body;
            try { body = readBody(exchange, route.equals("/api/collections/import") && method.equals("POST") ? MAX_IMPORT_BODY : MAX_BODY); }
            catch (IOException disconnected) { return; }
            if (route.equals("/api/messages/validate") && method.equals("POST")) {
                if (closed) throw new ApiException(503, "Service closed");
                ObjectNode result = JSON.createObjectNode();
                try { DICTIONARY.prepare(body); result.put("valid", true); }
                catch (FixDictionary.ValidationFailure failure) { result.put("valid", false).set("issue", failure.issue()); }
                respond(exchange, 200, result);
                return;
            }
            if (route.equals("/api/collections") || route.startsWith("/api/collections/") || route.equals("/api/saved-requests") || route.startsWith("/api/saved-requests/")) {
                if (closed) throw new ApiException(503, "Service closed");
                respond(exchange, 200, libraryMutation(route, method, body));
                return;
            }
            lifecycle.lock();
            try {
                if (closed) throw new ApiException(503, "Service closed");
                if (route.equals("/api/config-profiles") || route.startsWith("/api/config-profiles/")) profileMutation(route, method, body);
                else if (route.equals("/api/config") && method.equals("PUT")) updateConfig(body);
                else if (method.equals("POST")) {
                    if (route.startsWith("/api/session/")) {
                        String operation = route.substring("/api/session/".length());
                        if (!operation.equals("reset")) fieldsOnly(body, Set.of());
                        switch (operation) {
                            case "start" -> startEngine();
                            case "stop" -> stopEngine();
                            case "logon" -> logon();
                            case "logout" -> logout();
                            case "test-request" -> testRequest();
                            case "reset" -> reset(body);
                            default -> throw new ApiException(404, "Unknown endpoint");
                        }
                    } else if (route.equals("/api/quote-requests")) sendQuoteRequest(body);
                    else if (route.equals("/api/messages")) sendMessage(body);
                    else throw new ApiException(404, "Unknown endpoint");
                } else throw new ApiException(405, "Method not allowed");
                respond(exchange, 200, snapshot());
            } finally { lifecycle.unlock(); }
        } catch (ApiException e) {
            respond(exchange, e.code, JSON.createObjectNode().put("error", e.getMessage()));
        } catch (SQLiteStore.Failure e) {
            respond(exchange, e.code, JSON.createObjectNode().put("error", e.getMessage()));
        } catch (Exception e) {
            systemEvent("Command failed: " + safe(e.getMessage()), true);
            respond(exchange, 503, JSON.createObjectNode().put("error", "Engine command failed: " + safe(e.getMessage())));
        } finally { exchange.close(); }
    }

    private ObjectNode libraryMutation(String route, String method, ObjectNode body) {
        if (route.equals("/api/collections/import") && method.equals("POST")) return storage.importCollections(body);
        if (route.equals("/api/collections") && method.equals("POST")) return storage.createCollection(body);
        if (route.equals("/api/saved-requests") && method.equals("POST")) return storage.createRequest(body);
        if (route.startsWith("/api/collections/")) {
            String id = route.substring("/api/collections/".length());
            if (method.equals("PUT")) return storage.updateCollection(id, body);
            if (method.equals("DELETE")) return storage.deleteCollection(id, body);
        }
        if (route.startsWith("/api/saved-requests/")) {
            String id = route.substring("/api/saved-requests/".length());
            if (method.equals("PUT")) return storage.updateRequest(id, body);
            if (method.equals("DELETE")) return storage.deleteRequest(id, body);
        }
        throw new ApiException(405, "Method not allowed");
    }

    private void validateLocalRequest(HttpExchange exchange) {
        String host = exchange.getRequestHeaders().getFirst("Host");
        int port = exchange.getLocalAddress().getPort();
        if (host == null || (!host.equals("127.0.0.1:" + port) && !host.equals("localhost:" + port))) throw new ApiException(403, "Local Host header required");
        String origin = exchange.getRequestHeaders().getFirst("Origin");
        if (origin != null && !Set.of("http://localhost:3000", "http://127.0.0.1:3000").contains(origin)) throw new ApiException(403, "Origin is not allowed");
    }

    private ObjectNode readBody(HttpExchange exchange, int limit) throws IOException {
        String type = exchange.getRequestHeaders().getFirst("Content-Type");
        if (type == null || !type.split(";", 2)[0].trim().equalsIgnoreCase("application/json")) throw new ApiException(415, "Content-Type must be application/json");
        byte[] bytes = exchange.getRequestBody().readNBytes(limit + 1);
        if (bytes.length > limit) throw new ApiException(413, "Request body too large");
        try {
            JsonNode node = JSON.readTree(bytes);
            if (node == null || !node.isObject()) throw new ApiException(400, "JSON object required");
            return (ObjectNode) node;
        } catch (com.fasterxml.jackson.core.JsonProcessingException e) { throw new ApiException(400, "Invalid JSON"); }
    }

    private static void respond(HttpExchange exchange, int code, JsonNode body) throws IOException {
        byte[] bytes = JSON.writeValueAsBytes(body);
        exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        exchange.getResponseHeaders().set("Cache-Control", "no-store");
        try {
            exchange.sendResponseHeaders(code, bytes.length);
            exchange.getResponseBody().write(bytes);
        } catch (IOException disconnected) {
            // A cancelled browser request cannot change the FIX session's error state.
        }
    }

    private void stream(HttpExchange exchange) throws IOException {
        ArrayBlockingQueue<Boolean> queue = new ArrayBlockingQueue<>(1);
        subscribers.add(queue);
        exchange.getResponseHeaders().set("Content-Type", "text/event-stream; charset=utf-8");
        exchange.getResponseHeaders().set("Cache-Control", "no-cache, no-transform");
        try {
            exchange.sendResponseHeaders(200, 0);
            try (OutputStream output = exchange.getResponseBody()) {
                writeSnapshot(output);
                while (!closed) {
                    Boolean signal = queue.poll(15, TimeUnit.SECONDS);
                    if (signal == null) output.write(": keepalive\n\n".getBytes(StandardCharsets.UTF_8));
                    else writeSnapshot(output);
                    output.flush();
                }
            }
        } catch (IOException disconnected) {
            // EventSource closes its stream during navigation and reconnects normally.
        } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
        finally { subscribers.remove(queue); }
    }

    private void writeSnapshot(OutputStream output) throws IOException {
        output.write(("event: snapshot\ndata: " + JSON.writeValueAsString(snapshot()) + "\n\n").getBytes(StandardCharsets.UTF_8));
        output.flush();
    }
    private void changed() { subscribers.forEach(queue -> queue.offer(Boolean.TRUE)); }

    private void updateConfig(ObjectNode patch) throws IOException {
        fieldsOnly(patch, CONFIG_FIELDS);
        ObjectNode current;
        synchronized (stateLock) {
            if (connector != null) {
                patch.fieldNames().forEachRemaining(key -> {
                    if (!Objects.equals(config.get(key), patch.get(key))) throw new ApiException(409, "Stop the session before changing connection settings");
                });
            }
            current = config.deepCopy();
        }
        ObjectNode next = patchConfig(current, patch);
        ObjectNode updated;
        try { updated = storage.updateProfile(activeProfile.path("id").asText(), activeProfile.path("revision").asLong(), null, next); }
        catch (SQLiteStore.Failure failure) {
            if (failure.code != 503) throw failure;
            throw new IOException("Local configuration storage is unavailable", failure);
        }
        selectProfile(updated, next);
        changed();
    }

    private static ObjectNode profileSummary(ObjectNode profile) {
        return JSON.createObjectNode().put("id", profile.path("id").asText()).put("name", profile.path("name").asText()).put("revision", profile.path("revision").asLong());
    }

    private ObjectNode profileConfig(ObjectNode profile) {
        ObjectNode result = defaults();
        ObjectNode saved = (ObjectNode) profile.get("config");
        fieldsOnly(saved, CONFIG_FIELDS);
        if (!saved.has("senderCompId")) throw new ApiException(400, "Saved configuration must include senderCompId");
        for (String secret : SECRETS) if (saved.has(secret)) throw new ApiException(400, "Invalid secret field in saved profile");
        saved.fields().forEachRemaining(entry -> result.set(entry.getKey(), entry.getValue()));
        synchronized (stateLock) {
            ObjectNode remembered = profileSecrets.get(profile.path("id").asText());
            if (remembered != null) remembered.fields().forEachRemaining(entry -> result.set(entry.getKey(), entry.getValue()));
        }
        validateConfig(result);
        return result;
    }

    private ObjectNode publicProfile(String id) {
        lifecycle.lock();
        try {
            ObjectNode profile = storage.profile(id);
            ObjectNode result = profile.deepCopy();
            result.remove("legacyStore");
            result.set("config", sanitizedConfig(profileConfig(profile)));
            return result;
        } finally { lifecycle.unlock(); }
    }

    private static ObjectNode patchConfig(ObjectNode current, ObjectNode patch) {
        fieldsOnly(patch, CONFIG_FIELDS);
        ObjectNode next = current.deepCopy();
        // Credentials belong to the destination, not just the profile's display name.
        if (CREDENTIAL_CONTEXT.stream().anyMatch(key -> patch.has(key) && !Objects.equals(current.get(key), patch.get(key)))) SECRETS.forEach(key -> next.put(key, ""));
        patch.fields().forEachRemaining(entry -> next.set(entry.getKey(), entry.getValue()));
        validateConfig(next);
        return next;
    }

    private void selectProfile(ObjectNode profile, ObjectNode next) {
        synchronized (stateLock) {
            rememberSecrets(profile.path("id").asText(), next);
            boolean switched = !activeProfile.path("id").asText().equals(profile.path("id").asText());
            activeProfile = profile;
            config = next;
            if (connector == null) status.put("heartbeatInterval", next.path("heartbeatInterval").asInt());
            if (switched) {
                status.put("running", false).put("loggedOn", false).put("state", "stopped").putNull("error");
                status.put("senderSequence", 1).put("targetSequence", 1);
                for (String key : List.of("lastInboundAt", "lastOutboundAt", "lastInboundHeartbeatAt", "lastOutboundHeartbeatAt", "probe")) status.putNull(key);
            }
        }
    }

    private void rememberSecrets(String id, ObjectNode next) {
        ObjectNode secrets = JSON.createObjectNode();
        SECRETS.forEach(key -> secrets.put(key, next.path(key).asText()));
        profileSecrets.put(id, secrets);
    }

    private void profileMutation(String route, String method, ObjectNode body) throws IOException {
        if (connector != null) throw new ApiException(409, "Stop the session before changing configurations");
        if (route.equals("/api/config-profiles")) {
            if (!method.equals("POST")) throw new ApiException(405, "Method not allowed");
            fieldsOnly(body, Set.of("name", "config"));
            ObjectNode next = patchConfig(defaults(), configPatch(body));
            ObjectNode created = storage.createProfile(requiredString(body, "name"), next);
            selectProfile(created, next);
            systemEvent("Configuration selected: " + created.path("name").asText(), false);
            return;
        }
        String[] parts = route.substring("/api/config-profiles/".length()).split("/", -1);
        if (parts.length > 2 || (parts.length == 2 && !parts[1].equals("activate"))) throw new ApiException(404, "Unknown endpoint");
        String id = parts[0];
        long expected = expectedRevision(body);
        if (parts.length == 2) {
            if (!method.equals("POST")) throw new ApiException(405, "Method not allowed");
            fieldsOnly(body, Set.of("expectedRevision"));
            ObjectNode next = profileConfig(storage.profile(id));
            ObjectNode selected = storage.activateProfile(id, expected);
            selectProfile(selected, next);
            systemEvent("Configuration selected: " + selected.path("name").asText(), false);
        } else if (method.equals("PUT")) {
            fieldsOnly(body, Set.of("expectedRevision", "name", "config"));
            if (!body.has("name") && !body.has("config")) throw new ApiException(400, "Provide name or config");
            ObjectNode next = profileConfig(storage.profile(id));
            if (body.has("config")) next = patchConfig(next, configPatch(body));
            ObjectNode updated = storage.updateProfile(id, expected, body.has("name") ? requiredString(body, "name") : null, body.has("config") ? next : null);
            synchronized (stateLock) { rememberSecrets(id, next); }
            if (activeProfile.path("id").asText().equals(id)) selectProfile(updated, next);
        } else if (method.equals("DELETE")) {
            fieldsOnly(body, Set.of("expectedRevision"));
            storage.deleteProfile(id, expected);
            synchronized (stateLock) { profileSecrets.remove(id); }
        } else throw new ApiException(405, "Method not allowed");
        changed();
    }

    private static ObjectNode configPatch(ObjectNode body) {
        JsonNode value = body.get("config");
        if (value == null || !value.isObject()) throw new ApiException(400, "config must be an object");
        return (ObjectNode) value;
    }

    private static long expectedRevision(ObjectNode body) {
        JsonNode value = body.get("expectedRevision");
        if (value == null || !value.isIntegralNumber() || !value.canConvertToLong() || value.asLong() < 1) throw new ApiException(400, "expectedRevision must be a positive integer");
        return value.asLong();
    }

    private void startEngine() {
        if (connector != null) throw new ApiException(409, "Session is already running");
        ObjectNode settingsConfig;
        synchronized (stateLock) { settingsConfig = config.deepCopy(); }
        if (settingsConfig.path("tlsEnabled").asBoolean()) {
            if (settingsConfig.path("tlsTrustStorePath").asText().isEmpty()) throw new ApiException(400, "TLS requires a trust store");
            for (String key : List.of("tlsTrustStorePath", "tlsKeyStorePath")) {
                String value = settingsConfig.path(key).asText();
                if (!value.isEmpty() && !Files.isRegularFile(Path.of(value))) throw new ApiException(400, key + " must reference a readable store file");
            }
        }
        long currentGeneration = ++generation;
        Connector candidate = null;
        try {
            SessionID id = identity(settingsConfig);
            sessionID = id;
            SessionSettings settings = engineSettings(settingsConfig, id);
            Path store = storePath(settingsConfig);
            Path directory = dataPath;
            for (Path part : dataPath.relativize(store)) { directory = directory.resolve(part); privateDirectory(directory); }
            FileStoreFactory delegate = new FileStoreFactory(settings);
            MessageStoreFactory storeFactory = sid -> {
                MessageStore created = delegate.create(sid);
                try { secureChildren(store); }
                catch (IOException e) { try { if (created instanceof Closeable closeable) closeable.close(); } catch (IOException ignored) { } throw new RuntimeException("Cannot secure replay store", e); }
                return new ReplayStore(created);
            };
            Application application = new EngineApplication(currentGeneration);
            LogFactory logs = new TrafficLogFactory(currentGeneration);
            MessageFactory messages = new quickfix.fix44.MessageFactory();
            SocketInitiator initiator = new SocketInitiator(application, storeFactory, settings, logs, messages, 64);
            candidate = initiator;
            initiator.setIoFilterChainBuilder(chain -> {
                chain.addBefore(FIXProtocolCodecFactory.FILTER_NAME, "FIXFrameLimit", new FixFrameLimit());
                chain.addAfter(FIXProtocolCodecFactory.FILTER_NAME, "FIXFieldLimit", new IoFilterAdapter() {
                    @Override public void messageReceived(NextFilter next, IoSession session, Object message) throws Exception {
                        if (message instanceof String raw) parseTraffic(raw);
                        next.messageReceived(session, message);
                    }
                });
            });
            connector = candidate;
            Session createdSession = currentSession();
            if (createdSession != null) createdSession.addStateListener(new SessionStateListener() {
                @Override public void onDisconnect(SessionID disconnected) { updateDisconnected(currentGeneration); }
                @Override public void onConnectException(SessionID failed, Exception error) { if (currentGeneration == generation) systemEvent("Connection failed: " + safe(error.getMessage()), true); }
            });
            synchronized (stateLock) {
                status.put("running", true).put("loggedOn", false).put("state", "connecting").putNull("error");
                status.putNull("probe").put("heartbeatInterval", settingsConfig.path("heartbeatInterval").asInt());
            }
            candidate.start();
            changed();
        } catch (Exception e) {
            if (candidate != null) candidate.stop(true);
            connector = null;
            sessionID = null;
            synchronized (stateLock) { status.put("running", false).put("loggedOn", false).put("state", "error").put("error", safe(e.getMessage())); }
            systemEvent("Unable to start session: " + safe(e.getMessage()), true);
            throw new ApiException(503, "Unable to start session: " + safe(e.getMessage()));
        }
    }

    private SessionSettings engineSettings(ObjectNode cfg, SessionID id) throws IOException {
        SessionSettings settings = new SessionSettings();
        Map<String,String> entries = new LinkedHashMap<>();
        entries.put("ConnectionType", "initiator");
        entries.put("BeginString", "FIX.4.4");
        entries.put("SenderCompID", cfg.path("senderCompId").asText());
        entries.put("TargetCompID", cfg.path("targetCompId").asText());
        if (!cfg.path("senderSubId").asText().isEmpty()) entries.put("SenderSubID", cfg.path("senderSubId").asText());
        if (!cfg.path("targetSubId").asText().isEmpty()) entries.put("TargetSubID", cfg.path("targetSubId").asText());
        entries.put("NonStopSession", "Y");
        entries.put("HeartBtInt", cfg.path("heartbeatInterval").asText());
        entries.put("ReconnectInterval", "2");
        entries.put("LogonTimeout", "10");
        entries.put("LogoutTimeout", "2");
        entries.put("ResetOnLogon", "N"); entries.put("ResetOnLogout", "N"); entries.put("ResetOnDisconnect", "N");
        entries.put("RefreshOnLogon", "N"); entries.put("PersistMessages", "Y");
        entries.put("DataDictionary", "FIX44.xml");
        entries.put("FileStorePath", storePath(cfg).toString());
        entries.put("SocketConnectHost", cfg.path("host").asText());
        entries.put("SocketConnectPort", cfg.path("port").asText());
        if (cfg.path("tlsEnabled").asBoolean()) {
            entries.put("SocketUseSSL", "Y");
            entries.put("SocketTrustStore", cfg.path("tlsTrustStorePath").asText());
            entries.put("SocketTrustStorePassword", cfg.path("tlsTrustStorePassword").asText());
            entries.put("TrustStoreType", "PKCS12");
            if (!cfg.path("tlsKeyStorePath").asText().isEmpty()) {
                entries.put("SocketKeyStore", cfg.path("tlsKeyStorePath").asText());
                entries.put("SocketKeyStorePassword", cfg.path("tlsKeyStorePassword").asText());
                entries.put("KeyStoreType", "PKCS12");
            }
            entries.put("EndpointIdentificationAlgorithm", "HTTPS");
            entries.put("EnabledProtocols", "TLSv1.3,TLSv1.2");
            entries.put("ReverseDNSEnabled", "N");
        }
        entries.forEach((key, value) -> settings.setString(id, key, value));
        return settings;
    }

    private void stopEngine() {
        Connector current = connector;
        if (current == null) { synchronized (stateLock) { status.put("state", "stopped").putNull("error"); } changed(); return; }
        synchronized (stateLock) { status.put("state", "loggingOut"); }
        changed();
        Session session = currentSession();
        // The connector joins its callback thread here. It must run outside stateLock.
        current.stop(false);
        if (session != null) {
            synchronized (stateLock) { status.put("senderSequence", session.getExpectedSenderNum()).put("targetSequence", session.getExpectedTargetNum()); }
        }
        connector = null;
        sessionID = null;
        ++generation;
        synchronized (stateLock) {
            closeOutstanding("Session stopped");
            status.put("running", false).put("loggedOn", false).put("state", "stopped").putNull("error");
        }
        changed();
    }

    private void logon() {
        Session session = requireRunning();
        if (session.isLoggedOn()) throw new ApiException(409, "Session is already logged on");
        session.logon();
        synchronized (stateLock) { status.put("state", "connecting").putNull("error"); }
        changed();
    }
    private void logout() {
        Session session = requireRunning();
        session.logout("User requested logout");
        synchronized (stateLock) { status.put("state", session.isLoggedOn() ? "loggingOut" : "loggedOut"); }
        changed();
    }
    private void testRequest() {
        Session session = requireLoggedOn();
        String id = UUID.randomUUID().toString();
        synchronized (stateLock) { status.set("probe", JSON.createObjectNode().put("id", id).put("sentAt", now()).putNull("receivedAt")); }
        session.generateTestRequest(id);
        changed();
    }
    private void reset(ObjectNode body) throws IOException {
        fieldsOnly(body, Set.of("confirmed", "expectedProfileId", "expectedRevision"));
        if (!body.path("confirmed").isBoolean() || !body.path("confirmed").asBoolean()) throw new ApiException(400, "Reset requires confirmed=true");
        if (connector != null) throw new ApiException(409, "Stop the session before resetting sequences");
        if (body.has("expectedProfileId") || body.has("expectedRevision")) {
            if (!activeProfile.path("id").asText().equals(requiredString(body, "expectedProfileId")) || activeProfile.path("revision").asLong() != expectedRevision(body)) throw new ApiException(409, "Configuration changed; review the reset confirmation again");
        }
        Path store;
        synchronized (stateLock) { store = storePath(config); }
        Path directory = dataPath;
        for (Path part : dataPath.relativize(store)) {
            directory = directory.resolve(part);
            if (Files.isSymbolicLink(directory)) throw new IOException("Replay store cannot be a symbolic link");
        }
        if (Files.exists(store)) {
            if (Files.isSymbolicLink(store)) throw new IOException("Replay store cannot be a symbolic link");
            try (var paths = Files.walk(store)) {
                for (Path path : paths.sorted(Comparator.reverseOrder()).toList()) Files.delete(path);
            }
        }
        synchronized (stateLock) { status.put("senderSequence", 1).put("targetSequence", 1); }
        systemEvent("Session replay store and sequences explicitly reset", false);
    }

    private void sendQuoteRequest(ObjectNode body) {
        requireLoggedOn();
        fieldsOnly(body, Set.of("quoteReqId", "instruments"));
        String quoteReqId = optionalString(body, "quoteReqId");
        if (quoteReqId.isEmpty()) quoteReqId = "QR-" + UUID.randomUUID();
        cleanText(quoteReqId, "quoteReqId", 128, false);
        ArrayNode instruments = validateInstruments(body.get("instruments"));
        ObjectNode message = JSON.createObjectNode().put("msgType", "R");
        message.putArray("fields").add(JSON.createObjectNode().put("tag", 131).put("value", quoteReqId));
        ArrayNode entries = JSON.createArrayNode();
        for (JsonNode instrument : instruments) {
            ObjectNode entry = JSON.createObjectNode();
            ArrayNode fields = entry.putArray("fields");
            fields.add(JSON.createObjectNode().put("tag", 55).put("value", instrument.path("symbol").asText()));
            fields.add(JSON.createObjectNode().put("tag", 537).put("value", "0"));
            for (var item : Map.of("side", 54, "quantity", 38, "currency", 15).entrySet()) {
                String value = instrument.path(item.getKey()).asText();
                if (!value.isEmpty()) fields.add(JSON.createObjectNode().put("tag", item.getValue()).put("value", value));
            }
            entry.putArray("groups");
            entries.add(entry);
        }
        ObjectNode group = JSON.createObjectNode().put("tag", 146);
        group.set("entries", entries);
        message.putArray("groups").add(group);
        sendMessage(message);
    }

    private void sendMessage(ObjectNode body) {
        FixDictionary.Prepared prepared;
        try { prepared = DICTIONARY.prepare(body); }
        catch (IllegalArgumentException e) { throw new ApiException(400, e.getMessage()); }
        Session session = requireLoggedOn();
        String msgType = prepared.body().path("msgType").asText();
        String quoteReqId = msgType.equals("R") ? composedField(prepared.body(), 131) : "";
        ArrayNode instruments = trackedInstruments(prepared.body());
        boolean quoteTracking = instruments != null;
        RequestState request;
        synchronized (stateLock) {
            final String correlatedId = quoteReqId;
            if (msgType.equals("R") && requests.values().stream().anyMatch(r -> r.value.path("msgType").asText().equals("R") && r.value.path("quoteReqId").asText().equals(correlatedId))) throw new ApiException(409, "quoteReqId already exists in request history");
            ensureRequestCapacity();
            request = addRequest(prepared.body(), quoteReqId, quoteTracking ? instruments : JSON.createArrayNode(), quoteTracking);
        }
        try {
            if (!Session.sendToTarget(prepared.message(), session.getSessionID())) throw new ApiException(503, "Engine could not send message");
        } catch (SessionNotFound | RuntimeException e) {
            synchronized (stateLock) { request.value.put("status", "failed").put("error", safe(e.getMessage())); }
            changed();
            throw new ApiException(503, "Engine could not send message");
        }
        changed();
    }

    private static String composedField(JsonNode scope, int tag) {
        for (JsonNode field : scope.path("fields")) if (field.path("tag").asInt() == tag) return field.path("value").asText();
        return "";
    }
    private static ArrayNode trackedInstruments(ObjectNode body) {
        if (!body.path("msgType").asText().equals("R")) return null;
        ArrayNode instruments = JSON.createArrayNode();
        Set<String> symbols = new HashSet<>();
        for (JsonNode group : body.path("groups")) if (group.path("tag").asInt() == 146) {
            for (JsonNode entry : group.path("entries")) {
                String symbol = composedField(entry, 55), quoteType = composedField(entry, 537);
                if (!symbols.add(symbol) || (!quoteType.isEmpty() && !quoteType.equals("0"))) return null;
                instruments.add(JSON.createObjectNode().put("symbol", symbol).put("side", composedField(entry, 54)).put("quantity", composedField(entry, 38)).put("currency", composedField(entry, 15)));
            }
        }
        return instruments.isEmpty() ? null : instruments;
    }
    private final class EngineApplication implements Application {
        private final long ownGeneration;
        EngineApplication(long ownGeneration) { this.ownGeneration = ownGeneration; }
        private boolean active() { return ownGeneration == generation; }
        @Override public void onCreate(SessionID id) { }
        @Override public void onLogon(SessionID id) {
            if (!active()) return;
            synchronized (stateLock) { ++connection; status.put("loggedOn", true).put("state", "loggedOn").putNull("error"); }
            changed();
        }
        @Override public void onLogout(SessionID id) {
            if (!active()) return;
            updateDisconnected(ownGeneration);
        }
        @Override public void toAdmin(Message message, SessionID id) {
            if (!active()) return;
            try {
                if (message.getHeader().getString(35).equals("A")) {
                    synchronized (stateLock) {
                        if (!config.path("username").asText().isEmpty()) message.setString(553, config.path("username").asText());
                        if (!config.path("password").asText().isEmpty()) message.setString(554, config.path("password").asText());
                    }
                }
            } catch (FieldNotFound ignored) { }
        }
        @Override public void toApp(Message message, SessionID id) throws DoNotSend {
            if (!active()) return;
            // Resends must retain the original routing identity, including an absent tag.
            if (message.getHeader().getOptionalString(43).orElse("").equals("Y")) return;
            synchronized (stateLock) {
                String value = config.path("onBehalfOfCompId").asText();
                if (value.isEmpty()) message.getHeader().removeField(115);
                else message.getHeader().setString(115, value);
            }
        }
        @Override public void fromAdmin(Message message, SessionID id) throws FieldNotFound, RejectLogon {
            if (!active()) return;
            if (message.getHeader().getString(35).equals("A")) {
                // QFJ calls this from verify(), before processing incoming ResetSeqNumFlag.
                if (message.isSetField(141) && message.getBoolean(141)) throw new RejectLogon("Peer sequence reset is disabled; reset explicitly while stopped");

            }
        }
        @Override public void fromApp(Message message, SessionID id) throws FieldNotFound, UnsupportedMessageType {
            if (!active()) return;
            switch (message.getHeader().getString(35)) {
                case "S" -> receiveQuote(message);
                case "AG" -> receiveRejection(message);
                case "R" -> throw new UnsupportedMessageType();
                default -> { /* Valid application replies stay available in Traffic. */ }
            }
        }
    }

    private void receiveQuote(Message message) throws FieldNotFound {
        String quoteReqId = field(message,131);
        synchronized (stateLock) {
            RequestState request = findSent(quoteReqId);
            if (request == null) { systemEvent("Uncorrelated Quote received", false); return; }
            if (message.isSetField(537) && !message.getString(537).equals("0")) { systemEvent("Non-indicative Quote does not complete its indicative request", false); return; }
            String quoteId = message.getString(117);
            String symbol = message.getString(55);
            ArrayNode quotes = (ArrayNode) request.value.get("quotes");
            if (request.seenQuoteIds.contains(quoteId)) return;
            boolean known = false;
            for (JsonNode instrument : request.value.path("instruments")) if (instrument.path("symbol").asText().equals(symbol)) known = true;
            if (!known) { systemEvent("Quote symbol does not match its request",true); return; }
            ObjectNode row = JSON.createObjectNode().put("symbol",symbol).put("quoteId",quoteId);
            row.put("bid",field(message,132)).put("offer",field(message,133)).put("bidSize",field(message,134)).put("offerSize",field(message,135)).put("currency",field(message,15));
            try { validateQuoteValues(row); }
            catch (ApiException e) { request.value.put("status","failed").put("error","Invalid Quote values: " + e.getMessage()); request.seenQuoteIds.clear(); changed(); return; }
            if (request.seenQuoteIds.size() >= MAX_QUOTE_UPDATES) {
                request.value.put("status", "failed").put("error", "Quote update limit reached (1000)");
                request.seenQuoteIds.clear();
                changed();
                return;
            }
            request.seenQuoteIds.add(quoteId);
            // Keep the most recent Quote for each symbol; duplicate QuoteIDs remain ignored.
            for (int i=quotes.size()-1;i>=0;i--) if (quotes.get(i).path("symbol").asText().equals(symbol)) quotes.remove(i);
            quotes.add(row);
            request.value.put("status",quotes.size()==request.value.path("instruments").size() ? "quoted" : "partial");
            if (request.value.path("status").asText().equals("quoted")) request.seenQuoteIds.clear();
        }
        changed();
    }
    private void receiveRejection(Message message) throws FieldNotFound {
        synchronized (stateLock) {
            RequestState request = findSent(message.getString(131));
            if (request != null) {
                request.value.put("status","rejected").put("rejectionReason",message.getString(658)).put("text",field(message,58));
                request.seenQuoteIds.clear();
            }
            else systemEvent("Uncorrelated QuoteRequestReject received",false);
        }
        changed();
    }
    private RequestState findSent(String quoteReqId) {
        for (RequestState request : requests.values()) if (request.connection==connection && request.value.path("quoteReqId").asText().equals(quoteReqId) && Set.of("sent","partial").contains(request.value.path("status").asText())) return request;
        return null;
    }
    private RequestState addRequest(ObjectNode body, String quoteReqId, ArrayNode instruments, boolean quoteTracking) {
        String id=UUID.randomUUID().toString();
        ObjectNode safeBody = DICTIONARY.redacted(body);
        ObjectNode value=JSON.createObjectNode().put("id",id).put("quoteReqId",quoteReqId).put("direction","sent").put("createdAt",now()).put("status",quoteTracking ? "sent" : "accepted");
        value.put("msgType", body.path("msgType").asText()).put("responseTracking", quoteTracking ? "quote" : "traffic");
        value.set("fields", safeBody.get("fields")); value.set("groups", safeBody.get("groups"));
        value.set("instruments",instruments.deepCopy()); value.putArray("quotes"); value.put("rejectionReason","").put("text","").put("error","");
        RequestState request=new RequestState(value,connection); requests.put(id,request); return request;
    }
    private void ensureRequestCapacity() {
        if (requests.size()<200) return;
        Iterator<RequestState> iterator=requests.values().iterator();
        while (iterator.hasNext()) if (TERMINAL.contains(iterator.next().value.path("status").asText())) { iterator.remove(); return; }
        throw new ApiException(409,"Request history is full of outstanding requests");
    }
    private void closeOutstanding(String reason) {
        for (RequestState request:requests.values()) if (Set.of("sent","partial").contains(request.value.path("status").asText())) {
            request.value.put("status","closed").put("error",reason);
            request.seenQuoteIds.clear();
        }
    }

    private void updateDisconnected(long ownGeneration) {
        if (ownGeneration != generation) return;
        Session session = currentSession();
        boolean enabled = session != null && session.isEnabled();
        synchronized (stateLock) {
            status.put("loggedOn", false).put("state", enabled ? "connecting" : "loggedOut");
            closeOutstanding("Connection ended");
        }
        changed();
    }

    /** QFJ gap-fills administrative replay; secrets must never be written to the store. */
    private static final class ReplayStore implements MessageStore, Closeable {
        private final MessageStore delegate;
        ReplayStore(MessageStore delegate) { this.delegate = delegate; }
        @Override public boolean set(int sequence, String raw) throws IOException {
            List<RawField> fields;
            try { fields = parseRaw(raw); }
            catch (IllegalArgumentException e) { throw new IOException("Cannot persist malformed FIX replay message", e); }
            for (RawField field : fields) {
                if (field.tag() == 35 && Set.of("0","1","2","3","4","5","A").contains(field.value())) return true;
                if (SECRET_TAGS.contains(field.tag())) return true;
            }
            return delegate.set(sequence, raw);
        }
        @Override public void get(int start, int end, Collection<String> messages) throws IOException { delegate.get(start,end,messages); }
        @Override public int getNextSenderMsgSeqNum() throws IOException { return delegate.getNextSenderMsgSeqNum(); }
        @Override public int getNextTargetMsgSeqNum() throws IOException { return delegate.getNextTargetMsgSeqNum(); }
        @Override public void setNextSenderMsgSeqNum(int value) throws IOException { delegate.setNextSenderMsgSeqNum(value); }
        @Override public void setNextTargetMsgSeqNum(int value) throws IOException { delegate.setNextTargetMsgSeqNum(value); }
        @Override public void incrNextSenderMsgSeqNum() throws IOException { delegate.incrNextSenderMsgSeqNum(); }
        @Override public void incrNextTargetMsgSeqNum() throws IOException { delegate.incrNextTargetMsgSeqNum(); }
        @Override public Date getCreationTime() throws IOException { return delegate.getCreationTime(); }
        @Override public Calendar getCreationTimeCalendar() throws IOException { return delegate.getCreationTimeCalendar(); }
        @Override public void reset() throws IOException { delegate.reset(); }
        @Override public void refresh() throws IOException { delegate.refresh(); }
        @Override public void close() throws IOException { if (delegate instanceof Closeable closeable) closeable.close(); }
    }
    private final class TrafficLogFactory implements LogFactory {
        private final long ownGeneration;
        TrafficLogFactory(long ownGeneration) { this.ownGeneration=ownGeneration; }
        @Override public Log create(SessionID id) {
            return new Log() {
                @Override public void clear() { }
                @Override public void onIncoming(String raw) { if (ownGeneration==generation) rawEvent("in",raw); }
                @Override public void onOutgoing(String raw) { if (ownGeneration==generation) rawEvent("out",raw); }
                @Override public void onEvent(String text) { if (ownGeneration==generation) systemEvent(text,false); }
                @Override public void onErrorEvent(String text) { if (ownGeneration==generation) systemEvent(text,true); }
            };
        }
    }
    private void rawEvent(String direction,String raw) {
        List<RawField> parsedFields;
        try { parsedFields = parseTraffic(raw); }
        catch (IOException e) { systemEvent("FIX traffic omitted: " + e.getMessage(), false); return; }
        ObjectNode event=baseEvent(direction);
        ArrayNode fields=event.putArray("fields");
        StringBuilder rendered=new StringBuilder();
        String msgType=""; Integer sequence=null; String testId="";
        for (RawField parsed : parsedFields) {
            int tag = parsed.tag();
            String value = parsed.value();
            if (SECRET_TAGS.contains(tag)) value="[REDACTED]";
            fields.add(JSON.createObjectNode().put("tag",tag).put("name",DICTIONARY.fieldName(tag)).put("value",value));
            rendered.append(tag).append('=').append(value).append('|');
            if(tag==35)msgType=value;
            if(tag==34)try{sequence=Integer.parseInt(value);}catch(NumberFormatException ignored){}
            if(tag==112)testId=value;
        }
        event.put("msgType",msgType).put("raw",rendered.toString()).put("category",Set.of("0","1","2","3","4","5","A").contains(msgType)?"session":"application");
        if(sequence==null)event.putNull("sequence");else event.put("sequence",sequence);
        synchronized(stateLock) {
            String timestamp=event.path("timestamp").asText();
            status.put(direction.equals("in")?"lastInboundAt":"lastOutboundAt",timestamp);
            if(msgType.equals("0")) {
                status.put(direction.equals("in")?"lastInboundHeartbeatAt":"lastOutboundHeartbeatAt",timestamp);
                if(direction.equals("in") && status.path("probe").isObject() && status.path("probe").path("id").asText().equals(testId)) ((ObjectNode)status.get("probe")).put("receivedAt",timestamp);
            }
            if(sequence!=null)status.put(direction.equals("in")?"targetSequence":"senderSequence",sequence+1);
            addEvent(event);
        }
        changed();
    }
    private record RawField(int tag, String value) { }
    private static List<RawField> parseTraffic(String raw) throws IOException {
        if (raw.length() > FixFrameLimit.MAX_FRAME_BYTES) throw new IOException("FIX traffic exceeds 262144-byte limit");
        try { return parseRaw(raw, MAX_TRAFFIC_FIELDS, MAX_TRAFFIC_VALUE); }
        catch (IllegalArgumentException e) { throw new IOException(e.getMessage()); }
    }
    private static List<RawField> parseRaw(String raw) {
        return parseRaw(raw, Integer.MAX_VALUE, Integer.MAX_VALUE);
    }
    private static List<RawField> parseRaw(String raw, int maxFields, int maxValue) {
        List<RawField> result = new ArrayList<>();
        Map<Integer,Integer> lengths = new HashMap<>();
        Map<Integer,Integer> lengthToData = FixDictionary.DATA_LENGTHS;
        int offset = 0;
        while (offset < raw.length()) {
            int equals = raw.indexOf('=', offset);
            if (equals < offset) throw malformedTraffic();
            int tag;
            try { tag = Integer.parseInt(raw.substring(offset, equals)); }
            catch (NumberFormatException e) { throw malformedTraffic(); }
            int end = raw.indexOf('\u0001', equals + 1);
            if (lengthToData.containsValue(tag) && !lengths.containsKey(tag)) throw malformedTraffic();
            if (lengths.containsKey(tag)) {
                long expectedEnd = (long) equals + 1 + lengths.remove(tag);
                if (expectedEnd >= raw.length() || expectedEnd < equals + 1) throw malformedTraffic();
                end = (int) expectedEnd;
                if (raw.charAt(end) != '\u0001') throw malformedTraffic();
            }
            if (end < 0) throw malformedTraffic();
            if (result.size() >= maxFields || end - equals - 1 > maxValue)
                throw new IllegalArgumentException("FIX traffic exceeds field count or value limit (4096 fields / 16384 bytes)");
            String value = raw.substring(equals + 1, end);
            result.add(new RawField(tag, value));
            if (lengthToData.containsKey(tag)) {
                int length;
                try { length = Integer.parseInt(value); }
                catch (NumberFormatException e) { throw malformedTraffic(); }
                if (length < 0) throw malformedTraffic();
                lengths.put(lengthToData.get(tag), length);
            }
            offset = end + 1;
        }
        if (!lengths.isEmpty()) throw malformedTraffic();
        return result;
    }
    private static IllegalArgumentException malformedTraffic() {
        return new IllegalArgumentException("FIX traffic rejected: malformed fields or DATA length");
    }
    private void systemEvent(String message,boolean error) {
        ObjectNode event=baseEvent("system").put("msgType","").putNull("sequence").put("raw",safe(message)).put("category","system");event.putArray("fields");
        synchronized(stateLock) { addEvent(event); if(error)status.put("error",safe(message)); }
        changed();
    }
    private ObjectNode baseEvent(String direction) {return JSON.createObjectNode().put("id",eventIds.incrementAndGet()).put("timestamp",now()).put("direction",direction);}
    private void addEvent(ObjectNode event) {
        int bytes = eventBytes(event);
        if (bytes > MAX_TRAFFIC_BYTES) {
            event.put("raw", "FIX traffic omitted: rendered event exceeds 2 MiB");
            event.putArray("fields");
            bytes = eventBytes(event);
        }
        traffic.addFirst(new TrafficEvent(event, bytes));
        trafficBytes += bytes;
        while (traffic.size() > 500 || trafficBytes > MAX_TRAFFIC_BYTES) trafficBytes -= traffic.removeLast().bytes();
    }
    private static int eventBytes(ObjectNode event) {
        try { return JSON.writeValueAsBytes(event).length; }
        catch (IOException e) { throw new UncheckedIOException(e); }
    }
    private String safe(String value) {
        if(value==null)return "Unknown engine error";
        if(value.length()>4096)return "Engine diagnostic omitted: exceeds 4096 characters";
        String result=value;
        // Malformed binary credentials may contain delimiters, so omit raw frames from diagnostics.
        int frame = result.indexOf("8=FIX");
        if (frame >= 0) result = result.substring(0, frame) + "[FIX message omitted]";
        synchronized(stateLock) {
            for (ObjectNode secrets : profileSecrets.values()) for (String key : SECRETS) {
                String secret = secrets.path(key).asText();
                if (!secret.isEmpty()) result = result.replace(secret, "[REDACTED]");
            }
            if(config!=null)for(String key:SECRETS){String secret=config.path(key).asText();if(!secret.isEmpty())result=result.replace(secret,"[REDACTED]");}
        }
        // Also redact raw FIX credentials embedded in engine error text.
        String boundary = result.indexOf('\u0001') >= 0 ? "[^\u0001]*" : "[^|]*";
        return result.replaceAll("(?s)(?:554|925|96|91|89|213)=" + boundary, "[REDACTED]");
    }

    private Session currentSession() {SessionID id=sessionID;return id==null?null:Session.lookupSession(id);}
    private Session requireRunning() {Session session=currentSession();if(connector==null||session==null)throw new ApiException(409,"Start the session first");return session;}
    private Session requireLoggedOn() {
        Session session=requireRunning();
        if(!session.isLoggedOn()||!session.isEnabled())throw new ApiException(409,"Session must be logged on");
        return session;
    }
    private static SessionID identity(ObjectNode cfg) {return new SessionID("FIX.4.4",cfg.path("senderCompId").asText(),cfg.path("senderSubId").asText(),"",cfg.path("targetCompId").asText(),cfg.path("targetSubId").asText(),"","");}
    private Path storePath(ObjectNode cfg) {
        try {
            byte[] hash=MessageDigest.getInstance("SHA-256").digest(identity(cfg).toString().getBytes(StandardCharsets.UTF_8));
            Path base = dataPath.resolve("sessions");
            synchronized (stateLock) {
                if (!activeProfile.path("legacyStore").asBoolean()) base = base.resolve("profiles").resolve(activeProfile.path("id").asText());
            }
            return base.resolve(HexFormat.of().formatHex(hash));
        }
        catch(Exception e){throw new IllegalStateException(e);}
    }
    private static ObjectNode defaults() {
        return JSON.createObjectNode().put("host","127.0.0.1").put("port",9876).put("senderCompId","PABUMO").put("targetCompId","COUNTERPARTY").put("senderSubId","").put("targetSubId","").put("onBehalfOfCompId","").put("username","").put("password","").put("heartbeatInterval",30).put("tlsEnabled",false).put("tlsTrustStorePath","").put("tlsTrustStorePassword","").put("tlsKeyStorePath","").put("tlsKeyStorePassword","");
    }

    private static ObjectNode sanitizedConfig(ObjectNode cfg) {ObjectNode result=cfg.deepCopy();result.put("hasPassword",!cfg.path("password").asText().isEmpty()).put("hasTrustStorePassword",!cfg.path("tlsTrustStorePassword").asText().isEmpty()).put("hasKeyStorePassword",!cfg.path("tlsKeyStorePassword").asText().isEmpty());SECRETS.forEach(result::remove);return result;}
    private static void validateConfig(ObjectNode cfg) {
        fieldsOnly(cfg,CONFIG_FIELDS);
        for(String key:List.of("host","senderCompId","targetCompId","senderSubId","targetSubId","onBehalfOfCompId","username","password","tlsTrustStorePath","tlsTrustStorePassword","tlsKeyStorePath","tlsKeyStorePassword")) {
            String value=requiredString(cfg,key);cleanText(value,key,key.endsWith("Path")?4096:1024,!Set.of("host","senderCompId","targetCompId").contains(key));
        }
        for (String key : List.of("senderCompId", "targetCompId", "senderSubId", "targetSubId", "onBehalfOfCompId")) {
            String id = cfg.path(key).asText();
            if (!id.isEmpty() && !id.matches("[A-Za-z0-9_.-]+")) throw new ApiException(400, key + " may contain letters, digits, dot, underscore and hyphen");
        }
        integerRange(cfg,"port",1,65535);integerRange(cfg,"heartbeatInterval",1,3600);
        if(!cfg.path("tlsEnabled").isBoolean())throw new ApiException(400,"tlsEnabled must be boolean");
    }
    private static ArrayNode validateInstruments(JsonNode value) {
        if(value==null||!value.isArray()||value.isEmpty()||value.size()>100)throw new ApiException(400,"Provide 1 to 100 instruments");
        ArrayNode result=JSON.createArrayNode();Set<String> symbols=new HashSet<>();
        for(JsonNode row:value) {
            if(!row.isObject())throw new ApiException(400,"Instrument must be an object");fieldsOnly((ObjectNode)row,Set.of("symbol","side","quantity","currency"));
            String symbol=requiredString(row,"symbol");cleanText(symbol,"symbol",128,false);if(!symbols.add(symbol))throw new ApiException(400,"Duplicate symbol");
            String side=optionalString(row,"side"),quantity=optionalString(row,"quantity"),currency=optionalString(row,"currency");
            if(!Set.of("","1","2").contains(side))throw new ApiException(400,"Side must be 1 or 2");positiveDecimal(quantity,"quantity");currency(currency);
            result.add(JSON.createObjectNode().put("symbol",symbol).put("side",side).put("quantity",quantity).put("currency",currency));
        }return result;
    }
    private static void validateQuoteValues(ObjectNode row) {
        for(String key:List.of("bid","offer")) priceDecimal(row.path(key).asText(),key);
        for(String key:List.of("bidSize","offerSize")) positiveDecimal(row.path(key).asText(),key);
        String bid=row.path("bid").asText(),offer=row.path("offer").asText();
        if(bid.isEmpty()&&offer.isEmpty())throw new ApiException(400,"Price needs a bid or offer");
        if(!bid.isEmpty()&&!offer.isEmpty()&&new BigDecimal(bid).compareTo(new BigDecimal(offer))>0)throw new ApiException(400,"Bid must not exceed offer");
        if(bid.isEmpty()&&!row.path("bidSize").asText().isEmpty())throw new ApiException(400,"Bid size needs a bid");
        if(offer.isEmpty()&&!row.path("offerSize").asText().isEmpty())throw new ApiException(400,"Offer size needs an offer");
        currency(row.path("currency").asText());
    }
    private static void positiveDecimal(String value,String key) {if(value.isEmpty())return;if(value.length()>64||!value.matches("[0-9]+(?:\\.[0-9]+)?"))throw new ApiException(400,key+" must be a positive decimal string");if(new BigDecimal(value).signum()<=0)throw new ApiException(400,key+" must be positive");}
    private static void priceDecimal(String value,String key) {if(value.isEmpty())return;if(value.length()>64||!value.matches("-?[0-9]+(?:\\.[0-9]+)?"))throw new ApiException(400,key+" must be a finite decimal string");new BigDecimal(value);}
    private static void currency(String value) {if(!value.isEmpty()&&!value.matches("[A-Z]{3}"))throw new ApiException(400,"Currency must be three uppercase letters");}
    private static void integerRange(JsonNode node,String key,int min,int max) {if(!node.path(key).isIntegralNumber()||!node.path(key).canConvertToInt()||node.path(key).asInt()<min||node.path(key).asInt()>max)throw new ApiException(400,key+" is outside its valid range");}
    private static String requiredString(JsonNode node,String key) {JsonNode value=node.get(key);if(value==null||!value.isTextual())throw new ApiException(400,key+" must be a string");return value.asText();}
    private static String optionalString(JsonNode node,String key) {return node.has(key)?requiredString(node,key):"";}
    private static void cleanText(String value,String key,int max,boolean allowEmpty) {if((!allowEmpty&&value.isBlank())||value.length()>max||value.chars().anyMatch(c->c<32||c==127||c=='|'))throw new ApiException(400,"Invalid "+key);}
    private static void fieldsOnly(ObjectNode body,Set<String> allowed) {body.fieldNames().forEachRemaining(key->{if(!allowed.contains(key))throw new ApiException(400,"Unknown field: "+key);});}
    private static String field(FieldMap message,int tag) throws FieldNotFound {return message.isSetField(tag)?message.getString(tag):"";}
    private static String now() {return Instant.now().toString();}
    private static void privateDirectory(Path path) throws IOException {
        if(Files.isSymbolicLink(path))throw new IOException("Engine data cannot be a symbolic link");
        Files.createDirectories(path);
        try {Files.setPosixFilePermissions(path,PosixFilePermissions.fromString("rwx------"));}
        catch(UnsupportedOperationException e) {throw new IOException("Engine data requires owner-only filesystem permissions",e);}
        Path parent=path.getParent();
        if(parent!=null&&parent.getFileName()!=null&&parent.getFileName().toString().equals("sessions"))Files.setPosixFilePermissions(parent,PosixFilePermissions.fromString("rwx------"));
    }
    private static void privateFile(Path path) throws IOException {if(Files.isSymbolicLink(path))throw new IOException("Engine file cannot be a symbolic link");Files.setPosixFilePermissions(path,PosixFilePermissions.fromString("rw-------"));}
    private static void secureChildren(Path path) throws IOException {try(var paths=Files.list(path)){for(Path child:paths.toList())privateFile(child);}}
    @Override public void close() {
        lifecycle.lock();
        // Let notified SSE handlers close their final HTTP chunk before forcing connections shut.
        try {if(closed)return;stopEngine();closed=true;changed();HttpServer server=http;if(server!=null){server.stop(1);http=null;}httpExecutor.shutdownNow();try {storage.close();} catch(IOException failure) {systemEvent("Unable to close request storage",true);}}
        finally {lifecycle.unlock();}
    }
}
