package pabumo;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.Statement;
import java.time.Duration;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.*;

@Timeout(40)
class StorageSafetyTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String MESSAGE = "{\"msgType\":\"R\",\"fields\":[{\"tag\":131,\"value\":\"EXACT 01\"}],\"groups\":[]}";
    @TempDir Path temporary;

    @Test void freshStoreUsesCanonicalNameAndRetainsItsLockFileAcrossRestarts() throws Exception {
        Path data = directory("fresh");
        Path lock = data.resolve(".engine.lock");
        Object key;
        try (SQLiteStore store = open(data)) {
            assertTrue(Files.isRegularFile(data.resolve("pabumo.db"), LinkOption.NOFOLLOW_LINKS));
            assertMode(data.resolve("pabumo.db"), "rw-------");
            assertMode(lock, "rw-------");
            key = Files.readAttributes(lock, "unix:ino").get("ino");
            assertEquals("Default", store.activeProfile().path("name").asText());
            assertFalse(store.activeProfile().path("legacyStore").asBoolean());
            assertEquals(store.configuration(), store.activeProfile().path("config"));
            try (Connection connection = connect(data.resolve("pabumo.db")); Statement sql = connection.createStatement()) {
                try (var version = sql.executeQuery("PRAGMA user_version")) { assertTrue(version.next()); assertEquals(3, version.getInt(1)); }
                try (var tables = sql.executeQuery("SELECT COUNT(*) FROM sqlite_master WHERE type='table'")) { assertTrue(tables.next()); assertEquals(5, tables.getInt(1)); }
            }
            assertThrows(IOException.class, () -> open(data));
            try (SQLiteStore independent = open(directory("independent"))) {
                assertEquals("STABLE", independent.configuration().path("senderCompId").asText());
            }
            store.saveConfiguration(config("SAVED"));
        }
        assertTrue(Files.exists(lock), "Closing must not unlink the lock file and create an inode race");
        try (SQLiteStore reopened = open(data)) {
            assertEquals("SAVED", reopened.configuration().path("senderCompId").asText());
            assertEquals(key, Files.readAttributes(lock, "unix:ino").get("ino"));
        }
    }

    @Test void orphanSidecarsNeverPermitFreshCreation() throws Exception {
        for (String name : List.of("pabumo.db-journal", "pabumo.db-wal", "pabumo.db-shm")) {
            Path empty = directory("orphan-" + name);
            Path orphan = empty.resolve(name);
            Files.writeString(orphan, "unrecovered bytes");
            assertThrows(IOException.class, () -> open(empty), name);
            assertEquals("unrecovered bytes", Files.readString(orphan));
            assertFalse(Files.exists(empty.resolve("pabumo.db"), LinkOption.NOFOLLOW_LINKS));
        }
    }

    @Test void unsupportedVersionsAreRejectedWithoutChangingCurrentData() throws Exception {
        for (int version : List.of(0, 1, 2, 4)) {
            Path data = directory("schema-" + version); Path database = fixtureDatabase(data);
            try (Connection connection = connect(database); Statement sql = connection.createStatement()) { sql.execute("PRAGMA user_version=" + version); }
            byte[] before = Files.readAllBytes(database);
            assertThrows(IOException.class, () -> open(data));
            assertArrayEquals(before, Files.readAllBytes(database));
        }
    }

    @Test void nonemptyDirectoriesNeverCreateFreshStateOrAlterExistingFiles() throws Exception {
        for (String name : List.of("unsupported.db", "config.json", "sessions", "recovery-backups")) {
            Path data = directory("unsupported-" + name), file = data.resolve(name);
            if (name.equals("sessions") || name.equals("recovery-backups")) { Files.createDirectory(file); file = file.resolve("saved-bytes"); }
            Files.writeString(file, "Retained recovery bytes");
            assertThrows(IOException.class, () -> open(data));
            assertEquals("Retained recovery bytes", Files.readString(file));
            assertFalse(Files.exists(data.resolve("pabumo.db"), LinkOption.NOFOLLOW_LINKS));
        }
    }

    @Test void corruptUnsupportedAndUnrelatedDatabasesArePreservedWithoutFallback() throws Exception {
        for (String fault : List.of("header", "page", "version", "columns", "foreign-key", "profile")) {
            Path data = directory("invalid-" + fault);
            Path old = fixtureDatabase(data);
            if (fault.equals("header")) {
                byte[] bytes = Files.readAllBytes(old); bytes[0] = '!'; Files.write(old, bytes);
            } else if (fault.equals("page")) {
                byte[] bytes = Files.readAllBytes(old); Arrays.fill(bytes, 100, 120, (byte) 0xff); Files.write(old, bytes);
            } else {
                try (Connection connection = connect(old); Statement sql = connection.createStatement()) {
                    switch (fault) {
                        case "version" -> sql.execute("PRAGMA user_version=4");
                        case "columns" -> sql.execute("ALTER TABLE saved_requests RENAME COLUMN message_json TO unrelated");
                        case "foreign-key" -> sql.execute("UPDATE saved_requests SET collection_id='missing'");
                        case "profile" -> sql.execute("UPDATE config_profile_selection SET profile_id='missing'");
                        default -> fail(fault);
                    }
                }
            }
            byte[] original = Files.readAllBytes(old);
            assertThrows(IOException.class, () -> open(data), fault);
            assertArrayEquals(original, Files.readAllBytes(old), fault);
        }
    }

    @Test void failedConstructionReleasesTheLifetimeLockForRepairAndRetry() throws Exception {
        Path data = directory("retry");
        Files.writeString(data.resolve("pabumo.db"), "corrupt");
        assertThrows(IOException.class, () -> open(data));
        Files.delete(data.resolve("pabumo.db"));
        fixtureDatabase(data);
        try (SQLiteStore repaired = open(data)) {
            assertEquals("STABLE", repaired.configuration().path("senderCompId").asText());
        }
    }

    @Test void databaseAndLockSymlinksAreRejectedWithoutChangingTheirTargets() throws Exception {
        for (String name : List.of("pabumo.db", ".engine.lock")) {
            Path data = directory("symlink-" + name);
            Path outside = directory("target-" + name);
            Path target = name.equals(".engine.lock") ? Files.writeString(outside.resolve("lock"), "untouched lock") : fixtureDatabase(outside);
            byte[] original = Files.readAllBytes(target);
            Files.createSymbolicLink(data.resolve(name), target);
            assertThrows(IOException.class, () -> open(data), name);
            assertArrayEquals(original, Files.readAllBytes(target), name);
            assertTrue(Files.isSymbolicLink(data.resolve(name)));
            if (!name.equals("pabumo.db")) assertFalse(Files.exists(data.resolve("pabumo.db"), LinkOption.NOFOLLOW_LINKS));
        }
    }

    @Test void anActualHotRollbackJournalRecoversCommittedConfiguration() throws Exception {
        Path data = directory("rollback");
        fixtureDatabase(data);
        runCrashFixture("rollback", data);
        Path journal = data.resolve("pabumo.db-journal");
        assertTrue(Files.size(journal) > 512, "Fixture must leave a real rollback journal");
        byte[] header = Arrays.copyOf(Files.readAllBytes(journal), 8);
        assertFalse(Arrays.equals(new byte[8], header), "Fixture must leave a hot journal header");
        try (SQLiteStore recovered = open(data)) {
            assertEquals("STABLE", recovered.configuration().path("senderCompId").asText(), "Uncommitted changes must roll back");
            assertNoSidecars(data);
        }
        try (Connection connection = connect(data.resolve("pabumo.db")); Statement sql = connection.createStatement(); var mode = sql.executeQuery("PRAGMA journal_mode")) {
            assertTrue(mode.next()); assertEquals("delete", mode.getString(1));
        }
    }

    @Test void anActualUncheckpointedWalRetainsCommittedConfiguration() throws Exception {
        Path data = directory("wal");
        Path old = fixtureDatabase(data);
        runCrashFixture("wal", data);
        assertTrue(Files.size(data.resolve("pabumo.db-wal")) > 32, "Fixture must leave committed WAL pages");
        assertFalse(new String(Files.readAllBytes(old), StandardCharsets.ISO_8859_1).contains("WAL-COMMITTED"), "Committed value must still be outside the main file");
        try (SQLiteStore recovered = open(data)) {
            assertEquals("WAL-COMMITTED", recovered.configuration().path("senderCompId").asText(), "Committed WAL changes must survive");
            assertNoSidecars(data);
        }
        try (SQLiteStore reopened = open(data)) {
            assertEquals("WAL-COMMITTED", reopened.configuration().path("senderCompId").asText());
        }
    }

    @Test void anotherJvmCannotOpenTheStoreUntilItsOwnerCloses() throws Exception {
        Path data = directory("process-lock");
        Path ready = data.resolve("ready");
        Process owner = fixture("hold", data, ready);
        try {
            awaitReady(owner, ready);
            byte[] database = Files.readAllBytes(data.resolve("pabumo.db"));
            Process contender = fixture("open", data, data.resolve("contender-ready"));
            try {
                assertTrue(contender.waitFor(10, TimeUnit.SECONDS), "Contender must fail promptly");
                assertNotEquals(0, contender.exitValue(), output(contender));
                assertFalse(Files.exists(data.resolve("contender-ready")));
                assertArrayEquals(database, Files.readAllBytes(data.resolve("pabumo.db")));
            } finally { stop(contender); }
            owner.getOutputStream().write('\n'); owner.getOutputStream().flush();
            assertTrue(owner.waitFor(10, TimeUnit.SECONDS));
            assertEquals(0, owner.exitValue(), output(owner));
            assertTrue(Files.exists(data.resolve(".engine.lock")));
            try (SQLiteStore released = open(data)) {
                assertEquals("HELD", released.configuration().path("senderCompId").asText());
            }
        } finally { stop(owner); }
    }

    @Test void anOwnerProcessCrashReleasesTheLockWithoutLosingCommittedData() throws Exception {
        Path data = directory("process-crash");
        Path ready = data.resolve("ready");
        Process owner = fixture("hold", data, ready);
        try {
            awaitReady(owner, ready);
            owner.destroyForcibly();
            assertTrue(owner.waitFor(10, TimeUnit.SECONDS));
            assertTrue(Files.exists(data.resolve(".engine.lock")));
            try (SQLiteStore recovered = open(data)) {
                assertEquals("HELD", recovered.configuration().path("senderCompId").asText());
            }
        } finally { stop(owner); }
    }

    private Path directory(String name) throws IOException { return Files.createDirectory(temporary.resolve(name)); }
    private static ObjectNode config(String sender) { return JSON.createObjectNode().put("senderCompId", sender); }
    private static Connection connect(Path path) throws Exception {
        Class.forName("org.sqlite.JDBC");
        return DriverManager.getConnection("jdbc:sqlite:" + path);
    }
    private static void assertMode(Path path, String mode) throws IOException {
        assertEquals(PosixFilePermissions.fromString(mode), Files.getPosixFilePermissions(path, LinkOption.NOFOLLOW_LINKS), path.toString());
    }
    private static void assertNoSidecars(Path data) {
        for (String suffix : List.of("-journal", "-wal", "-shm")) assertFalse(Files.exists(data.resolve("pabumo.db" + suffix), LinkOption.NOFOLLOW_LINKS), suffix);
    }
    private static SQLiteStore open(Path data) throws IOException { return new SQLiteStore(data, config("STABLE")); }
    private static Path fixtureDatabase(Path data) throws Exception {
        try (SQLiteStore store = open(data)) {
            String collection = store.createCollection(JSON.createObjectNode().put("name", "Exact library")).path("collection").path("id").asText();
            ObjectNode message = (ObjectNode) JSON.readTree(MESSAGE);
            ObjectNode body = JSON.createObjectNode().put("name", "Exact request").put("collectionId", collection); body.set("message", message);
            store.createRequest(body);
        }
        return data.resolve("pabumo.db");
    }

    private static Process fixture(String action, Path data, Path ready) throws IOException {
        String classpath = System.getProperty("surefire.test.class.path", System.getProperty("java.class.path"));
        return new ProcessBuilder(Path.of(System.getProperty("java.home"), "bin", "java").toString(), "-cp", classpath,
                StorageSafetyProcess.class.getName(), action, data.toString(), ready.toString()).redirectErrorStream(true).start();
    }
    private static void runCrashFixture(String action, Path data) throws Exception {
        Process process = fixture(action, data, data.resolve("unused"));
        try {
            assertTrue(process.waitFor(10, TimeUnit.SECONDS), "Crash fixture must exit promptly");
            assertEquals(0, process.exitValue(), output(process));
        } finally { stop(process); }
    }
    private static void awaitReady(Process process, Path ready) throws Exception {
        long deadline = System.nanoTime() + Duration.ofSeconds(10).toNanos();
        while (!Files.exists(ready) && process.isAlive() && System.nanoTime() < deadline) Thread.sleep(20);
        assertTrue(Files.exists(ready), process.isAlive() ? "Fixture did not acquire its store" : output(process));
    }
    private static String output(Process process) throws IOException { return new String(process.getInputStream().readAllBytes(), StandardCharsets.UTF_8); }
    private static void stop(Process process) throws InterruptedException {
        if (process.isAlive()) { process.destroyForcibly(); assertTrue(process.waitFor(10, TimeUnit.SECONDS)); }
    }
}
