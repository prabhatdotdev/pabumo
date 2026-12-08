package pabumo;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.io.TempDir;
import quickfix.Message;
import quickfix.SessionID;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.sql.Connection;
import java.sql.DriverManager;
import java.time.Duration;
import java.time.Instant;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static pabumo.FixEngineIntegrationTest.await;
import static pabumo.FixEngineIntegrationTest.freePort;
import static org.junit.jupiter.api.Assertions.*;

@Timeout(40)
class ConfigProfilesIntegrationTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final List<String> SECRET_FLAGS = List.of("hasPassword", "hasTrustStorePassword", "hasKeyStorePassword");
    @TempDir Path temporary;
    private FixEngineService service;
    private final HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3)).build();

    @BeforeEach void open() throws Exception { restart(); }
    @AfterEach void close() { if (service != null) service.close(); }

    @Test void currentProfilesKeepExplicitIdentityIdsRevisionsSelectionAndReplayOnRestart() throws Exception {
        String original = activeId();
        ObjectNode explicit = config().put("senderCompId", "SAVED-SENDER").put("targetCompId", "SAVED-PEER").put("senderSubId", "SUB-S").put("targetSubId", "SUB-T");
        String selected = create("Saved explicit", explicit).path("activeProfile").path("id").asText();
        JsonNode summaries = profiles().deepCopy();
        JsonNode detail = detail(selected).deepCopy();
        Path replay = data().resolve("sessions/profiles").resolve(selected).resolve(identityHash(explicit)).resolve("preserved-replay.body");
        Files.createDirectories(replay.getParent());
        byte[] bytes = "Saved replay must keep its identity and bytes".getBytes(StandardCharsets.UTF_8);
        Files.write(replay, bytes);
        restart();
        assertEquals(selected, activeId()); assertEquals(summaries, profiles()); assertEquals(detail, detail(selected));
        assertArrayEquals(bytes, Files.readAllBytes(replay));
        activate(original); restart(); assertEquals(original, activeId());
        create("New profile", JSON.createObjectNode());
        assertEquals("PABUMO", snapshot().path("config").path("senderCompId").asText());
    }

    @Test void missingPersistedSenderFailsWithoutChangingDatabaseOrReplay() throws Exception {
        String selected = activeId();
        ObjectNode incomplete = config(); incomplete.remove("senderCompId");
        Path replay = data().resolve("sessions/profiles").resolve(selected).resolve("preserved.body");
        Files.createDirectories(replay.getParent()); Files.writeString(replay, "Preserve sequence identity");
        service.close();
        try (Connection database = database(); var statement = database.prepareStatement("UPDATE app_config SET payload=? WHERE id=1"); var profile = database.prepareStatement("UPDATE config_profiles SET payload=? WHERE id=?")) {
            statement.setString(1, incomplete.toString()); statement.executeUpdate();
            profile.setString(1, incomplete.toString()); profile.setString(2, selected); profile.executeUpdate();
        }
        byte[] bytes = Files.readAllBytes(data().resolve("pabumo.db"));
        assertThrows(java.io.IOException.class, () -> new FixEngineService(data()));
        assertArrayEquals(bytes, Files.readAllBytes(data().resolve("pabumo.db")));
        assertEquals("Preserve sequence identity", Files.readString(replay));
    }

    @Test void replayWithoutDatabaseNeverCreatesFreshState() throws Exception {
        Path data = temporary.resolve("replay-only");
        Path replay = data.resolve("sessions").resolve("saved.body");
        Files.createDirectories(replay.getParent()); Files.writeString(replay, "Retained replay");
        assertThrows(java.io.IOException.class, () -> new FixEngineService(data));
        assertFalse(Files.exists(data.resolve("pabumo.db")));
        assertEquals("Retained replay", Files.readString(replay));
    }

    @Test void danglingStorageMarkersNeverCreateFreshState() throws Exception {
        for (String marker : List.of("config.json", "sessions")) {
            Path invalid = temporary.resolve("dangling-" + marker); Files.createDirectories(invalid);
            Files.createSymbolicLink(invalid.resolve(marker), invalid.resolve("absent-target"));
            assertThrows(java.io.IOException.class, () -> new FixEngineService(invalid));
            assertTrue(Files.isSymbolicLink(invalid.resolve(marker)));
            assertFalse(Files.exists(invalid.resolve("pabumo.db")));
        }
    }

    @Test void profilesRoundTripAllSettingsRevisionsSelectionAndCompatibilityEndpoint() throws Exception {
        JsonNode initial = snapshot().path("activeProfile");
        String original = initial.path("id").asText();
        UUID.fromString(original);
        assertEquals("Default", initial.path("name").asText());
        assertEquals(1, profiles().size());
        assertFalse(profiles().get(0).has("config"), "Summaries must not load connection settings");
        ObjectNode config = config();
        config.put("host", "localhost").put("port", 19876).put("senderCompId", "PABUMO_UAT")
                .put("targetCompId", "PEER_UAT").put("senderSubId", "DESK_1").put("targetSubId", "DESK_2")
                .put("onBehalfOfCompId", "Firm.UAT_1-Route").put("username", "uat-user").put("heartbeatInterval", 47)
                .put("tlsEnabled", true).put("tlsTrustStorePath", temporary.resolve("trust store.p12").toString())
                .put("tlsKeyStorePath", temporary.resolve("client certificate.p12").toString());
        JsonNode created = create(" UAT ", config);
        String uat = created.path("activeProfile").path("id").asText();
        assertNotEquals(original, uat);
        assertEquals("UAT", created.path("activeProfile").path("name").asText());
        assertEquals(1, revision(uat));
        for (var fields = config.fields(); fields.hasNext();) {
            var field = fields.next();
            assertEquals(field.getValue(), detail(uat).path("config").get(field.getKey()), field.getKey());
        }
        JsonNode stored = detail(uat);
        Instant.parse(stored.path("createdAt").asText());
        Instant.parse(stored.path("updatedAt").asText());
        assertEquals(200, call("PUT", "/api/config", JSON.createObjectNode().put("heartbeatInterval", 48)).code);
        assertEquals(2, revision(uat));
        assertEquals(48, detail(uat).path("config").path("heartbeatInterval").asInt());
        mutate("PUT", route(uat), JSON.createObjectNode().put("expectedRevision", 2).put("name", "Production"));
        assertEquals(3, revision(uat));
        assertEquals(stored.path("createdAt"), detail(uat).path("createdAt"));
        restart();
        assertEquals(uat, snapshot().path("activeProfile").path("id").asText());
        assertEquals("Production", snapshot().path("activeProfile").path("name").asText());
        assertEquals(48, snapshot().path("config").path("heartbeatInterval").asInt());
        assertFalse(snapshot().path("status").path("running").asBoolean());
        activate(original);
        assertEquals("PABUMO", snapshot().path("config").path("senderCompId").asText());
        assertEquals("", snapshot().path("config").path("onBehalfOfCompId").asText());
        Path replay = data().resolve("sessions/profiles").resolve(uat).resolve("preserved-replay.body");
        Files.createDirectories(replay.getParent());
        Files.writeString(replay, "Deleting a profile must retain its replay bytes");
        mutate("DELETE", route(uat), expected(uat));
        assertEquals(404, call("GET", route(uat), null).code);
        assertEquals("Deleting a profile must retain its replay bytes", Files.readString(replay));
        assertEquals(409, call("DELETE", route(original), expected(original)).code);
        assertEquals(1, profiles().size());
        assertTrue(snapshot().path("events").findValuesAsText("raw").stream().anyMatch(text -> text.contains("Default")), "Selection must be visible in system Traffic");
    }

    @Test void profileValidationAndStaleMutationsLeaveBothSelectionAndConfigurationUntouched() throws Exception {
        String original = activeId();
        for (JsonNode name : List.of(JSON.nullNode(), JSON.getNodeFactory().numberNode(12), JSON.getNodeFactory().textNode("  "),
                JSON.getNodeFactory().textNode("x".repeat(121)), JSON.getNodeFactory().textNode("line\nbreak"))) {
            ObjectNode body = JSON.createObjectNode(); body.set("name", name); body.set("config", config());
            assertEquals(400, call("POST", "/api/config-profiles", body).code);
        }
        assertEquals(409, call("POST", "/api/config-profiles", creation(" default ", config())).code);
        assertEquals(400, call("POST", "/api/config-profiles", creation("Unknown", config().put("mode", "initiator"))).code);
        String second = create("Other", config()).path("activeProfile").path("id").asText();
        JsonNode before = snapshot();
        assertEquals(400, call("PUT", route(second), JSON.createObjectNode().put("name", "Missing revision")).code);
        assertEquals(400, call("DELETE", route(original), JSON.createObjectNode().put("expectedRevision", 0)).code);
        assertEquals(409, call("PUT", route(second), JSON.createObjectNode().put("expectedRevision", 99).put("name", "Stale")).code);
        assertEquals(409, call("POST", route(original) + "/activate", JSON.createObjectNode().put("expectedRevision", 99)).code);
        assertEquals(409, call("DELETE", route(original), JSON.createObjectNode().put("expectedRevision", 99)).code);
        assertEquals(409, call("PUT", route(second), JSON.createObjectNode().put("expectedRevision", 1).put("name", "DEFAULT")).code);
        assertEquals(404, call("GET", route(UUID.randomUUID().toString()), null).code);
        assertEquals(before, snapshot());
        assertEquals("Other", detail(second).path("name").asText());
    }

    @Test void credentialsAreProfileScopedNeverCopiedOrPersistedAndClearWhenRoutingOrAuthenticationChanges() throws Exception {
        String first = activeId();
        ObjectNode passwords = secrets("A");
        mutate("PUT", "/api/config", passwords);
        assertFlags(detail(first).path("config"), true, true, true);
        ObjectNode copied = config();
        String second = create("Separate credentials", copied).path("activeProfile").path("id").asText();
        assertFlags(detail(second).path("config"), false, false, false);
        mutate("PUT", route(second), patch(second, secrets("B")));
        activate(first);
        assertFlags(snapshot().path("config"), true, true, true);
        mutate("PUT", route(first), patch(first, JSON.createObjectNode().put("onBehalfOfCompId", "Firm.A")));
        assertFlags(snapshot().path("config"), true, true, true);
        ObjectNode authChanges = JSON.createObjectNode().put("host", "localhost").put("port", 12345)
                .put("senderCompId", "NEW-SENDER").put("targetCompId", "NEW-TARGET").put("senderSubId", "NEW-SUB-S")
                .put("targetSubId", "NEW-SUB-T").put("username", "NEW-USER").put("tlsEnabled", true)
                .put("tlsTrustStorePath", temporary.resolve("new-trust.p12").toString()).put("tlsKeyStorePath", temporary.resolve("new-key.p12").toString());
        for (var fields = authChanges.fields(); fields.hasNext();) {
            var field = fields.next();
            mutate("PUT", route(first), patch(first, secrets("A")));
            ObjectNode changed = JSON.createObjectNode(); changed.set(field.getKey(), field.getValue());
            mutate("PUT", route(first), patch(first, changed));
            assertFlags(snapshot().path("config"), false, false, false);
        }
        mutate("PUT", route(first), patch(first, secrets("A")));
        mutate("PUT", route(first), patch(first, JSON.createObjectNode().put("port", 12346).put("password", "explicit-replacement-password-secret")));
        assertFlags(snapshot().path("config"), true, false, false);
        activate(second);
        assertFlags(snapshot().path("config"), true, true, true);
        assertFalse(profiles().toString().contains("password-secret"));
        assertFalse(snapshot().toString().contains("password-secret"));
        try (Connection database = database(); var statement = database.createStatement()) {
            database.setAutoCommit(false);
            statement.executeUpdate("UPDATE app_config SET payload=payload||' ' WHERE id=1");
            assertTrue(Files.exists(data().resolve("pabumo.db-journal")));
            assertNoSecretsOnDisk(List.of("A-password-secret", "A-trust-secret", "A-key-secret", "B-password-secret", "B-trust-secret", "B-key-secret", "explicit-replacement-password-secret"));
            database.rollback();
        }
        restart();
        assertEquals(second, activeId());
        for (String id : List.of(first, second)) assertFlags(detail(id).path("config"), false, false, false);
    }

    @Test void profileCapacityDoesNotEvictAndAllowsUpdatingExistingProfiles() throws Exception {
        String original = activeId();
        String now = Instant.now().toString();
        try (Connection database = database(); var insert = database.prepareStatement("INSERT INTO config_profiles(id,name,revision,created_at,updated_at,payload,legacy_store) VALUES(?,?,1,?,?,?,0)")) {
            database.setAutoCommit(false);
            for (int i = 0; i < 98; i++) {
                insert.setString(1, UUID.randomUUID().toString()); insert.setString(2, "Fixture " + i);
                insert.setString(3, now); insert.setString(4, now); insert.setString(5, config().toString()); insert.executeUpdate();
            }
            database.commit();
        }
        String last = create("x".repeat(120), config()).path("activeProfile").path("id").asText();
        assertEquals(100, profiles().size());
        JsonNode before = snapshot();
        assertEquals(409, call("POST", "/api/config-profiles", creation("Over capacity", config())).code);
        assertEquals(before, snapshot());
        mutate("PUT", route(last), JSON.createObjectNode().put("name", "Renamed at capacity").put("expectedRevision", 1));
        activate(original);
        assertEquals(100, profiles().size());
    }

    @Test void concurrentProfileSavesCommitOneRevisionWithoutMixingConfiguration() throws Exception {
        String id = activeId();
        long revision = revision(id);
        var gate = new java.util.concurrent.CountDownLatch(1);
        try (var executor = java.util.concurrent.Executors.newVirtualThreadPerTaskExecutor()) {
            var replies = new java.util.ArrayList<java.util.concurrent.Future<Reply>>();
            for (int i = 0; i < 8; i++) {
                int writer = i;
                replies.add(executor.submit(() -> {
                    gate.await();
                    ObjectNode body = JSON.createObjectNode().put("expectedRevision", revision).put("name", "Writer " + writer);
                    body.set("config", JSON.createObjectNode().put("onBehalfOfCompId", "WRITER-" + writer));
                    return call("PUT", route(id), body);
                }));
            }
            gate.countDown();
            int accepted = 0, conflicts = 0;
            for (var result : replies) {
                int code = result.get(10, java.util.concurrent.TimeUnit.SECONDS).code;
                if (code == 200) accepted++; else if (code == 409) conflicts++; else fail("Unexpected status " + code);
            }
            assertEquals(1, accepted); assertEquals(7, conflicts);
        }
        JsonNode stored = detail(id);
        assertEquals(revision + 1, stored.path("revision").asLong());
        String writer = stored.path("name").asText().substring("Writer ".length());
        assertEquals("WRITER-" + writer, stored.path("config").path("onBehalfOfCompId").asText());
        assertEquals(stored.path("config"), snapshot().path("config"));
    }

    @Test void failedStorageWritesRollBackProfilesSelectionCurrentConfigAndRememberedSecrets() throws Exception {
        String original = activeId();
        mutate("PUT", "/api/config", secrets("A"));
        JsonNode before = snapshot();
        JsonNode list = profiles();
        try (Connection database = database(); var statement = database.createStatement()) {
            statement.execute("CREATE TRIGGER fail_selection BEFORE UPDATE ON config_profile_selection BEGIN SELECT RAISE(ABORT, 'fixture storage failure'); END");
        }
        Reply failed = call("POST", "/api/config-profiles", creation("Must roll back", config()));
        assertEquals(503, failed.code);
        assertFalse(failed.body.toString().contains("fixture storage failure"));
        assertEquals(list, profiles());
        assertEquals(before.path("activeProfile"), snapshot().path("activeProfile"));
        assertEquals(before.path("config"), snapshot().path("config"));
        try (Connection database = database(); var statement = database.createStatement()) {
            statement.execute("DROP TRIGGER fail_selection");
            statement.execute("CREATE TRIGGER fail_config BEFORE UPDATE ON app_config BEGIN SELECT RAISE(ABORT, 'fixture config failure'); END");
        }
        ObjectNode bad = patch(original, JSON.createObjectNode().put("port", 12345).put("password", "failed-write-password-secret"));
        assertEquals(503, call("PUT", route(original), bad).code);
        assertEquals(list, profiles());
        assertEquals(before.path("activeProfile"), snapshot().path("activeProfile"));
        assertEquals(before.path("config"), snapshot().path("config"));
        assertFlags(detail(original).path("config"), true, true, true);
        try (Connection database = database(); var statement = database.createStatement()) { statement.execute("DROP TRIGGER fail_config"); }
        String inactive = create("Inactive", config()).path("activeProfile").path("id").asText();
        activate(original);
        JsonNode stored = detail(inactive);
        try (Connection database = database(); var statement = database.createStatement()) {
            statement.execute("CREATE TRIGGER fail_delete BEFORE DELETE ON config_profiles BEGIN SELECT RAISE(ABORT, 'fixture delete failure'); END");
        }
        assertEquals(503, call("DELETE", route(inactive), expected(inactive)).code);
        assertEquals(stored, detail(inactive)); assertEquals(original, activeId());
    }

    @Test void profileMutationsRequireStopAndCannotStartOrTransmitAutomatically() throws Exception {
        String first = activeId();
        String second = create("Alternate", config()).path("activeProfile").path("id").asText();
        activate(first);
        int port = freePort();
        mutate("PUT", "/api/config", JSON.createObjectNode().put("port", port));
        try (FixPeer peer = new FixPeer(port)) {
            peer.start();
            mutate("POST", "/api/session/start", JSON.createObjectNode());
            await(() -> loggedOn() && peer.loggedOn());
            long revision = revision(first);
            for (Reply reply : List.of(
                    call("POST", "/api/config-profiles", creation("While running", config())),
                    call("PUT", route(first), JSON.createObjectNode().put("expectedRevision", revision).put("name", "Changed")),
                    call("PUT", route(second), patch(second, JSON.createObjectNode().put("host", "localhost"))),
                    call("POST", route(second) + "/activate", expected(second)),
                    call("DELETE", route(second), expected(second)))) assertEquals(409, reply.code);
            assertEquals(first, activeId()); assertEquals(revision, revision(first));
            assertTrue(peer.applications.isEmpty());
            mutate("POST", "/api/session/stop", JSON.createObjectNode());
            await(() -> !peer.loggedOn());
            activate(second);
            assertFalse(snapshot().path("status").path("running").asBoolean());
            assertEquals(1, peer.logons.get());
        }
    }

    @Test void profileSelectionAndConfigurationChangesReachExistingSseConsumers() throws Exception {
        HttpResponse<java.io.InputStream> stream = client.send(HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + service.httpPort() + "/api/events")).GET().build(), HttpResponse.BodyHandlers.ofInputStream());
        assertEquals(200, stream.statusCode());
        try (var reader = new java.io.BufferedReader(new java.io.InputStreamReader(stream.body(), StandardCharsets.UTF_8));
             var executor = java.util.concurrent.Executors.newVirtualThreadPerTaskExecutor()) {
            assertEquals("event: snapshot", reader.readLine());
            assertTrue(reader.readLine().startsWith("data: ")); assertEquals("", reader.readLine());
            JsonNode created = create("SSE profile", config().put("onBehalfOfCompId", "SSE-FIRM"));
            String selected = created.path("activeProfile").path("id").asText();
            var received = executor.submit(() -> {
                for (String line; (line = reader.readLine()) != null;) {
                    if (!line.startsWith("data: ")) continue;
                    JsonNode snapshot = JSON.readTree(line.substring(6));
                    if (selected.equals(snapshot.path("activeProfile").path("id").asText())) return snapshot;
                }
                throw new AssertionError("SSE ended before profile selection");
            }).get(5, java.util.concurrent.TimeUnit.SECONDS);
            assertEquals("SSE-FIRM", received.path("config").path("onBehalfOfCompId").asText());
        }
    }

    @Test void racingProfileSelectionAndStartConnectsOnlyTheSelectedCounterparty() throws Exception {
        int portA = freePort(), portB = freePort();
        String first = activeId();
        mutate("PUT", "/api/config", JSON.createObjectNode().put("port", portA).put("senderCompId", "FIRST").put("targetCompId", "PEER-A"));
        String second = create("Second", config().put("port", portB).put("senderCompId", "SECOND").put("targetCompId", "PEER-B")).path("activeProfile").path("id").asText();
        activate(first);
        ObjectNode selection = expected(second);
        try (FixPeer a = new FixPeer(portA, Map.of(), "PEER-A", "FIRST");
             FixPeer b = new FixPeer(portB, Map.of(), "PEER-B", "SECOND");
             var executor = java.util.concurrent.Executors.newVirtualThreadPerTaskExecutor()) {
            a.start(); b.start();
            var gate = new java.util.concurrent.CountDownLatch(1);
            var start = executor.submit(() -> { gate.await(); return call("POST", "/api/session/start", JSON.createObjectNode()); });
            var activate = executor.submit(() -> { gate.await(); return call("POST", route(second) + "/activate", selection); });
            gate.countDown();
            assertEquals(200, start.get(10, java.util.concurrent.TimeUnit.SECONDS).code);
            int selected = activate.get(10, java.util.concurrent.TimeUnit.SECONDS).code;
            assertTrue(selected == 200 || selected == 409);
            FixPeer peer = selected == 200 ? b : a;
            FixPeer unused = selected == 200 ? a : b;
            await(() -> loggedOn() && peer.loggedOn());
            assertEquals(selected == 200 ? second : first, activeId());
            assertEquals(selected == 200 ? portB : portA, snapshot().path("config").path("port").asInt());
            sendQuote("SERIALIZED-START"); await(() -> peer.messages("R", "SERIALIZED-START").size() == 1);
            assertEquals(0, unused.logons.get()); assertTrue(unused.applications.isEmpty());
            mutate("POST", "/api/session/stop", JSON.createObjectNode());
        }
    }

    @Test void corruptProfilesCannotShareLegacyReplayOrResetExistingDatabaseAndFiles() throws Exception {
        create("Second legacy path", config());
        Path replay = data().resolve("sessions").resolve(identityHash(config())).resolve("preserved.body");
        Files.createDirectories(replay.getParent()); Files.writeString(replay, "Legacy replay must remain intact\u0001");
        byte[] replayBytes = Files.readAllBytes(replay);
        service.close();
        try (Connection database = database(); var statement = database.createStatement()) {
            statement.execute("DROP INDEX IF EXISTS config_profiles_legacy_store");
            statement.execute("UPDATE config_profiles SET legacy_store=1");
        }
        byte[] databaseBytes = Files.readAllBytes(data().resolve("pabumo.db"));
        assertThrows(java.io.IOException.class, () -> new FixEngineService(data()));
        assertArrayEquals(databaseBytes, Files.readAllBytes(data().resolve("pabumo.db")));
        assertArrayEquals(replayBytes, Files.readAllBytes(replay));
    }

    @Test void staleResetConfirmationsCannotDeleteAnotherProfileOrAChangedConfiguration() throws Exception {
        String first = activeId();
        long firstRevision = revision(first);
        Path firstStore = data().resolve("sessions/profiles").resolve(first).resolve(identityHash(config()));
        Files.createDirectories(firstStore); Files.writeString(firstStore.resolve("first.body"), "First profile replay");
        Map<Path, byte[]> firstBytes = files(firstStore);
        String second = create("Second reset target", config()).path("activeProfile").path("id").asText();
        Path secondStore = data().resolve("sessions/profiles").resolve(second).resolve(identityHash(config()));
        Files.createDirectories(secondStore); Files.writeString(secondStore.resolve("second.body"), "Second profile replay");
        Map<Path, byte[]> secondBytes = files(secondStore);
        ObjectNode confirmation = JSON.createObjectNode().put("confirmed", true).put("expectedProfileId", first).put("expectedRevision", firstRevision);
        assertEquals(409, call("POST", "/api/session/reset", confirmation).code);
        assertFilesUnchanged(firstStore, firstBytes); assertFilesUnchanged(secondStore, secondBytes);
        activate(first);
        mutate("PUT", route(first), patch(first, JSON.createObjectNode().put("onBehalfOfCompId", "CHANGED-FIRM")));
        assertEquals(409, call("POST", "/api/session/reset", confirmation).code);
        assertFilesUnchanged(firstStore, firstBytes); assertFilesUnchanged(secondStore, secondBytes);
        confirmation.put("expectedRevision", revision(first));
        mutate("POST", "/api/session/reset", confirmation);
        assertFalse(Files.exists(firstStore)); assertFilesUnchanged(secondStore, secondBytes);
    }

    @Test void resetRejectsSymlinkedProfileStoreAncestorsWithoutDeletingExternalReplay() throws Exception {
        Path sessions = data().resolve("sessions");
        Path profiles = sessions.resolve("profiles");
        Path profile = profiles.resolve(activeId());
        Path store = profile.resolve(identityHash(config()));
        int index = 0;
        for (Path link : List.of(sessions, profiles, profile)) {
            Path external = temporary.resolve("external-replay-" + index++);
            Path externalStore = external.resolve(link.relativize(store));
            Files.createDirectories(externalStore);
            Files.writeString(externalStore.resolve("external.body"), "External replay must never be deleted");
            Map<Path, byte[]> before = files(external);
            Files.createDirectories(link.getParent()); Files.createSymbolicLink(link, external);
            assertEquals(503, call("POST", "/api/session/reset", JSON.createObjectNode().put("confirmed", true)).code);
            assertTrue(Files.isSymbolicLink(link)); assertFilesUnchanged(external, before);
            Files.delete(link);
        }
    }

    @Test void identicalCompIdsUseSeparatePeerSequencesAndReplayAndResetOnlyTheActiveProfile() throws Exception {
        int portA = freePort(), portB = freePort();
        String first = activeId();
        mutate("PUT", "/api/config", JSON.createObjectNode().put("port", portA).put("onBehalfOfCompId", "Firm.A").put("username", "PROFILE-A-USER").put("password", "PROFILE-A-PASSWORD"));
        ObjectNode copied = config().put("port", portB).put("onBehalfOfCompId", "Firm.B").put("username", "PROFILE-B-USER").put("password", "PROFILE-B-PASSWORD");
        String second = create("Second peer", copied).path("activeProfile").path("id").asText();
        activate(first);
        Message original;
        int nextA;
        try (FixPeer peer = persistentPeer(portA, "peer-a")) {
            peer.expectedUsername = "PROFILE-A-USER"; peer.expectedPassword = "PROFILE-A-PASSWORD";
            peer.start(); mutate("POST", "/api/session/start", JSON.createObjectNode());
            await(() -> loggedOn() && peer.loggedOn());
            sendQuote("PROFILE-A-1"); sendQuote("PROFILE-A-2");
            await(() -> peer.messages("R", "PROFILE-A-2").size() == 1);
            original = peer.messages("R", "PROFILE-A-1").getFirst();
            assertEquals(2, original.getHeader().getInt(34));
            nextA = snapshot().path("status").path("senderSequence").asInt();
            mutate("POST", "/api/session/stop", JSON.createObjectNode()); await(() -> !peer.loggedOn());
        }
        Path firstStore = data().resolve("sessions/profiles").resolve(first).resolve(identityHash(config()));
        assertTrue(Files.isDirectory(firstStore));
        activate(second);
        try (FixPeer peer = persistentPeer(portB, "peer-b")) {
            peer.expectedUsername = "PROFILE-B-USER"; peer.expectedPassword = "PROFILE-B-PASSWORD";
            peer.start(); mutate("POST", "/api/session/start", JSON.createObjectNode());
            await(() -> loggedOn() && peer.loggedOn());
            sendQuote("PROFILE-B-1"); await(() -> peer.messages("R", "PROFILE-B-1").size() == 1);
            assertEquals(2, peer.messages("R", "PROFILE-B-1").getFirst().getHeader().getInt(34));
            assertEquals("Firm.B", peer.messages("R", "PROFILE-B-1").getFirst().getHeader().getString(115));
            mutate("POST", "/api/session/stop", JSON.createObjectNode()); await(() -> !peer.loggedOn());
        }
        Path secondStore = data().resolve("sessions/profiles").resolve(second).resolve(identityHash(config()));
        Map<Path, byte[]> secondBytes = files(secondStore);
        assertFalse(secondBytes.isEmpty());
        activate(first);
        assertEquals(first, activeId());
        try (FixPeer peer = persistentPeer(portA, "peer-a")) {
            peer.expectedUsername = "PROFILE-A-USER"; peer.expectedPassword = "PROFILE-A-PASSWORD";
            peer.start(); mutate("POST", "/api/session/start", JSON.createObjectNode());
            await(() -> loggedOn() && peer.loggedOn());
            sendQuote("PROFILE-A-RETURN"); await(() -> peer.messages("R", "PROFILE-A-RETURN").size() == 1);
            assertTrue(peer.messages("R", "PROFILE-A-RETURN").getFirst().getHeader().getInt(34) > nextA);
            Message resend = new Message(); resend.getHeader().setString(35, "2");
            resend.setInt(7, original.getHeader().getInt(34)); resend.setInt(16, original.getHeader().getInt(34)); peer.send(resend);
            await(() -> peer.inboundWire.stream().anyMatch(raw -> raw.contains("131=PROFILE-A-1\u0001") && raw.contains("43=Y\u0001")));
            String replay = peer.inboundWire.stream().filter(raw -> raw.contains("131=PROFILE-A-1\u0001") && raw.contains("43=Y\u0001")).findFirst().orElseThrow();
            assertTrue(replay.contains("115=Firm.A\u0001")); assertFalse(replay.contains("PROFILE-B-1"));
            mutate("POST", "/api/session/stop", JSON.createObjectNode()); await(() -> !peer.loggedOn());
        }
        assertFilesUnchanged(secondStore, secondBytes);
        mutate("POST", "/api/session/reset", JSON.createObjectNode().put("confirmed", true));
        assertFalse(Files.exists(firstStore));
        assertFilesUnchanged(secondStore, secondBytes);
        assertEquals(1, snapshot().path("status").path("senderSequence").asInt());
        activate(second);
        try (FixPeer peer = persistentPeer(portB, "peer-b")) {
            peer.expectedUsername = "PROFILE-B-USER"; peer.expectedPassword = "PROFILE-B-PASSWORD";
            peer.start(); mutate("POST", "/api/session/start", JSON.createObjectNode());
            await(() -> loggedOn() && peer.loggedOn());
            sendQuote("PROFILE-B-RETURN"); await(() -> peer.messages("R", "PROFILE-B-RETURN").size() == 1);
            assertTrue(peer.messages("R", "PROFILE-B-RETURN").getFirst().getHeader().getInt(34) > 2);
            mutate("POST", "/api/session/stop", JSON.createObjectNode());
        }
        restart();
        assertEquals(second, activeId());
        assertFlags(snapshot().path("config"), false, false, false);
    }

    private void restart() throws Exception { if (service != null) service.close(); service = new FixEngineService(data()); service.startHttp(0); }
    private Path data() { return temporary.resolve("service"); }
    private Connection database() throws Exception { return database(data()); }
    private static Connection database(Path path) throws Exception { return DriverManager.getConnection("jdbc:sqlite:" + path.resolve("pabumo.db")); }
    private JsonNode snapshot() { return mutate("GET", "/api/session", null); }
    private JsonNode profiles() { return mutate("GET", "/api/config-profiles", null).path("profiles"); }
    private JsonNode detail(String id) { return mutate("GET", route(id), null); }
    private String activeId() { return snapshot().path("activeProfile").path("id").asText(); }
    private long revision(String id) { return detail(id).path("revision").asLong(); }
    private ObjectNode expected(String id) { return JSON.createObjectNode().put("expectedRevision", revision(id)); }
    private static String route(String id) { return "/api/config-profiles/" + id; }
    private ObjectNode config() { ObjectNode value = (ObjectNode) snapshot().path("config").deepCopy(); SECRET_FLAGS.forEach(value::remove); return value; }
    private JsonNode create(String name, ObjectNode config) { return mutate("POST", "/api/config-profiles", creation(name, config)); }
    private static ObjectNode creation(String name, ObjectNode config) { ObjectNode body = JSON.createObjectNode().put("name", name); body.set("config", config); return body; }
    private ObjectNode patch(String id, ObjectNode config) { ObjectNode body = expected(id); body.set("config", config); return body; }
    private void activate(String id) { mutate("POST", route(id) + "/activate", expected(id)); }
    private boolean loggedOn() { return snapshot().path("status").path("loggedOn").asBoolean(); }
    private void sendQuote(String id) { ObjectNode body = JSON.createObjectNode().put("quoteReqId", id); body.putArray("instruments").addObject().put("symbol", "EUR/USD"); mutate("POST", "/api/quote-requests", body); }
    private FixPeer persistentPeer(int port, String name) throws Exception { Path path = temporary.resolve(name); Files.createDirectories(path); return new FixPeer(port, Map.of("FileStorePath", path.toString())); }
    private static ObjectNode secrets(String name) { return JSON.createObjectNode().put("password", name + "-password-secret").put("tlsTrustStorePassword", name + "-trust-secret").put("tlsKeyStorePassword", name + "-key-secret"); }
    private static void assertFlags(JsonNode config, boolean password, boolean trust, boolean key) { assertEquals(password, config.path(SECRET_FLAGS.get(0)).asBoolean()); assertEquals(trust, config.path(SECRET_FLAGS.get(1)).asBoolean()); assertEquals(key, config.path(SECRET_FLAGS.get(2)).asBoolean()); }
    private void assertNoSecretsOnDisk(List<String> secrets) throws Exception { try (var files = Files.walk(data())) { for (Path path : files.filter(Files::isRegularFile).toList()) { String value = new String(Files.readAllBytes(path), StandardCharsets.ISO_8859_1); for (String secret : secrets) assertFalse(value.contains(secret), path.toString()); } } }
    private static String identityHash(JsonNode config) throws Exception { SessionID identity = new SessionID("FIX.4.4", config.path("senderCompId").asText(), config.path("senderSubId").asText(), "", config.path("targetCompId").asText(), config.path("targetSubId").asText(), "", ""); return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(identity.toString().getBytes(StandardCharsets.UTF_8))); }
    private static Map<Path, byte[]> files(Path root) throws Exception { try (var files = Files.walk(root)) { return files.filter(Files::isRegularFile).collect(java.util.stream.Collectors.toMap(root::relativize, path -> { try { return Files.readAllBytes(path); } catch (java.io.IOException e) { throw new java.io.UncheckedIOException(e); } })); } }
    private static void assertFilesUnchanged(Path root, Map<Path, byte[]> expected) throws Exception { assertEquals(expected.keySet(), files(root).keySet()); for (var file : expected.entrySet()) assertArrayEquals(file.getValue(), Files.readAllBytes(root.resolve(file.getKey()))); }
    private JsonNode mutate(String method, String route, JsonNode body) { Reply reply = call(method, route, body); assertEquals(200, reply.code, reply.body.toString()); return reply.body; }
    private Reply call(String method, String route, JsonNode body) {
        try {
            HttpRequest.Builder request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + service.httpPort() + route)).timeout(Duration.ofSeconds(8));
            if (body != null) request.header("Content-Type", "application/json");
            request.method(method, body == null ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofString(body.toString()));
            HttpResponse<String> reply = client.send(request.build(), HttpResponse.BodyHandlers.ofString());
            return new Reply(reply.statusCode(), JSON.readTree(reply.body()));
        } catch (Exception e) { throw new IllegalStateException(method + " " + route, e); }
    }
    private record Reply(int code, JsonNode body) {}
}
