package pabumo;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.io.TempDir;
import quickfix.Group;
import quickfix.Message;
import quickfix.Session;
import quickfix.SessionID;
import quickfix.SessionSettings;
import quickfix.FileStoreFactory;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HexFormat;
import java.util.Map;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermission;
import java.time.Duration;
import java.util.List;
import java.util.Set;

import static org.junit.jupiter.api.Assertions.*;

@Timeout(30)
class FixEngineIntegrationTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    @TempDir Path temporary;
    private FixEngineService service;
    private final HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3)).build();

    @BeforeEach void open() throws Exception {
        service = new FixEngineService(temporary.resolve("service"));
        service.startHttp(0);
    }

    @AfterEach void close() { if (service != null) service.close(); }

    @ParameterizedTest @ValueSource(booleans = {false, true})
    void oversizedDeclaredFrameDisconnectsBeforeItsBodyAndCanReconnect(boolean complete) throws Exception {
        int port = freePort();
        // Gap-fill the rejected test message on reconnect instead of replaying the attack forever.
        try (FixPeer peer = new FixPeer(port, Map.of("HeartBtInt", "30", "PersistMessages", "N"))) {
            peer.start();
            configure(port);
            assertEquals(200, call("PUT", "/api/config", "{\"heartbeatInterval\":30}").code);
            assertEquals(200, action("start").code);
            await(this::loggedOn);
            assertEquals(200, action("test-request").code);
            await(() -> snapshot().path("status").path("probe").hasNonNull("receivedAt"));
            if (complete) peer.send(businessReject("x".repeat(256 * 1024)));
            else assertTrue(Session.lookupSession(peer.id).getResponder().send("8=FIX.4.4\u00019=999999999\u0001"));
            long deadline = System.nanoTime() + Duration.ofSeconds(3).toNanos();
            while (loggedOn() && System.nanoTime() < deadline) Thread.sleep(10);
            assertFalse(loggedOn(), "Reject oversized BodyLength without waiting for the body");
            assertTrue(snapshot().path("events").findValuesAsText("raw").stream().anyMatch(value -> value.contains("FIX frame rejected")));
            await(this::loggedOn);
            assertEquals(200, action("test-request").code);
            await(() -> snapshot().path("status").path("probe").hasNonNull("receivedAt"));
        }
    }

    @Test void trafficEvictsByBytesAndKeepsNewestEvents() throws Exception {
        var rawEvent = FixEngineService.class.getDeclaredMethod("rawEvent", String.class, String.class);
        rawEvent.setAccessible(true);
        String payload = "x".repeat(12_000);
        for (int i = 0; i < 120; i++)
            rawEvent.invoke(service, "in", "35=j\u000134=" + i + "\u000158=" + payload + "\u0001");
        JsonNode events = snapshot().path("events");
        assertTrue(events.size() < 120, "Byte budget must evict below the 500-event ceiling");
        assertEquals(119, events.get(0).path("fields").get(1).path("value").asInt());
        int bytes = 0;
        for (JsonNode event : events) bytes += JSON.writeValueAsBytes(event).length;
        assertTrue(bytes <= 2 * 1024 * 1024, "Retained event JSON must stay within 2 MiB");
    }

    @ParameterizedTest @ValueSource(booleans = {false, true}) @Timeout(60)
    void oversizedDecodedValueDisconnectsBeforeLoggingAndLeavesControlApiOperational(boolean tlsEnabled) throws Exception {
        int port = freePort();
        TlsFixture tls = tlsEnabled ? new TlsFixture(temporary.resolve("tls-limit")) : null;
        try (FixPeer peer = new FixPeer(port, tls == null ? Map.of() : tls.serverSettings("server", false))) {
            peer.start();
            configure(port);
            if (tls != null) configureTls(tls.trustStore("server"), null);
            assertEquals(200, action("start").code);
            await(this::loggedOn);
            String oversized = "PRIVATE-OVERSIZE-" + "x".repeat(16 * 1024);
            peer.send(businessReject(oversized));
            await(() -> !loggedOn());
            assertFalse(snapshot().toString().contains("PRIVATE-OVERSIZE-"));
            assertTrue(snapshot().path("events").findValuesAsText("raw").stream().anyMatch(value -> value.contains("field count or value limit")));
            assertEquals(200, action("stop").code);
            assertEquals(200, call("GET", "/api/config", null).code);
        }
    }

    @Test void trafficLimitsCoverFieldCountsDiagnosticsAndOutboundLoggingWithoutPartialSecrets() throws Exception {
        var parse = FixEngineService.class.getDeclaredMethod("parseTraffic", String.class);
        parse.setAccessible(true);
        assertNotNull(parse.invoke(null, "58=x\u0001".repeat(4096)));
        assertNotNull(parse.invoke(null, "58=" + "x".repeat(16 * 1024) + '\u0001'));
        for (String raw : List.of("58=x\u0001".repeat(4097), "58=" + "x".repeat(16 * 1024 + 1) + '\u0001')) {
            var failure = assertThrows(java.lang.reflect.InvocationTargetException.class, () -> parse.invoke(null, raw));
            assertInstanceOf(java.io.IOException.class, failure.getCause());
        }
        var rawEvent = FixEngineService.class.getDeclaredMethod("rawEvent", String.class, String.class);
        rawEvent.setAccessible(true);
        for (String direction : List.of("in", "out"))
            rawEvent.invoke(service, direction, "35=j\u000158=" + "x".repeat(16 * 1024 + 1) + "\u0001554=tail-secret\u0001");
        var systemEvent = FixEngineService.class.getDeclaredMethod("systemEvent", String.class, boolean.class);
        systemEvent.setAccessible(true);
        systemEvent.invoke(service, "diagnostic-secret".repeat(1000), true);
        String snapshot = snapshot().toString();
        assertFalse(snapshot.contains("tail-secret"));
        assertFalse(snapshot.contains("diagnostic-secret"));
        assertTrue(snapshot.contains("FIX traffic omitted"));
        assertTrue(snapshot.contains("Engine diagnostic omitted"));
    }

    @Test void paddedNumericTagsCannotSkipValueLimitsOrFollowingFields() throws Exception {
        int port = freePort();
        try (FixPeer peer = new FixPeer(port, Map.of("HeartBtInt", "30"))) {
            peer.start();
            configure(port);
            assertEquals(200, call("PUT", "/api/config", "{\"heartbeatInterval\":30}").code);
            assertEquals(200, action("start").code);
            await(this::loggedOn);
            int initialSequence = snapshot().path("status").path("targetSequence").asInt();
            sendPaddedText(peer, "PADDED-CONTROL");
            await(() -> snapshot().path("status").path("targetSequence").asInt() > initialSequence);
            assertTrue(loggedOn(), "Supported numeric tag representations must remain usable");
            int expectedSequence = snapshot().path("status").path("targetSequence").asInt();
            sendPaddedText(peer, "PADDED-PRIVATE-" + "x".repeat(16 * 1024));
            long deadline = System.nanoTime() + Duration.ofSeconds(3).toNanos();
            while (loggedOn() && System.nanoTime() < deadline) Thread.sleep(10);
            assertFalse(loggedOn(), "Padded tags must not bypass incoming value validation");
            assertFalse(snapshot().toString().contains("PADDED-PRIVATE-"));
            assertEquals(expectedSequence, snapshot().path("status").path("targetSequence").asInt());
            assertEquals(200, action("stop").code);
            assertTrue(snapshot().path("events").findValuesAsText("raw").stream().anyMatch(raw -> raw.contains("58=PADDED-CONTROL|")));
        }
    }

    @Test void boundedParsingRejectsEveryIncompleteParseInsteadOfReturningAPrefix() throws Exception {
        var parse = FixEngineService.class.getDeclaredMethod("parseTraffic", String.class);
        parse.setAccessible(true);
        assertNotNull(parse.invoke(null, "000000058=x\u0001"));
        for (String malformed : List.of("35=j\u0001bad", "35=j\u0001bad=x\u0001", "35=j\u000158=x",
                "35=j\u000195=20\u000196=short\u0001", "35=j\u000195=-1\u000196=x\u0001", "35=j\u000195=bad\u0001",
                "35=j\u000195=1\u000196=xy\u0001", "000000058=x\u0001" + "58=x\u0001".repeat(4096),
                "000000058=" + "x".repeat(16 * 1024 + 1) + '\u0001')) {
            var failure = assertThrows(java.lang.reflect.InvocationTargetException.class, () -> parse.invoke(null, malformed), malformed.substring(0, Math.min(40, malformed.length())));
            assertInstanceOf(java.io.IOException.class, failure.getCause());
        }
    }

    @Test void validatesConfigurationAndKeepsSecretsOutOfResponsesAndDisk() throws Exception {
        JsonNode defaults = call("GET", "/api/config", null).body;
        assertEquals("PABUMO", defaults.path("senderCompId").asText());
        assertFalse(snapshot().path("status").path("running").asBoolean());
        for (String field : List.of("mode", "responseMode", "prices", "tlsClientAuth")) assertFalse(defaults.has(field), field);
        for (String removed : List.of("{\"mode\":\"acceptor\"}", "{\"responseMode\":\"manual\"}", "{\"prices\":[]}", "{\"tlsClientAuth\":true}"))
            assertEquals(400, call("PUT", "/api/config", removed).code, removed);
        assertEquals(404, call("POST", "/api/quote-requests/removed/response", "{}").code);
        assertEquals(400, call("PUT", "/api/config", "{\"port\":0}").code);
        assertEquals(400, call("PUT", "/api/config", "{\"heartbeatInterval\":0}").code);
        Reply secret = call("PUT", "/api/config", """
                {"password":"integration-password-secret","tlsTrustStorePassword":"integration-trust-secret",
                 "tlsKeyStorePassword":"integration-key-secret"}
                """);
        assertEquals(200, secret.code);
        assertFalse(secret.body.toString().contains("integration-password-secret"));
        JsonNode sanitized = call("GET", "/api/config", null).body;
        assertTrue(sanitized.path("hasPassword").asBoolean());
        assertTrue(sanitized.path("hasTrustStorePassword").asBoolean());
        assertTrue(sanitized.path("hasKeyStorePassword").asBoolean());
        assertFalse(sanitized.has("password"));
        assertEquals(200, call("PUT", "/api/config", "{\"heartbeatInterval\":31}").code);
        assertTrue(call("GET", "/api/config", null).body.path("hasPassword").asBoolean());
        assertEquals(200, call("PUT", "/api/config", "{\"password\":\"\"}").code);
        assertFalse(call("GET", "/api/config", null).body.path("hasPassword").asBoolean());
        try (var paths = Files.walk(temporary.resolve("service"))) {
            for (Path file : paths.filter(Files::isRegularFile).toList()) {
                String data = new String(Files.readAllBytes(file), StandardCharsets.ISO_8859_1);
                assertFalse(data.contains("integration-password-secret"), file.toString());
                assertFalse(data.contains("integration-trust-secret"), file.toString());
                assertFalse(data.contains("integration-key-secret"), file.toString());
            }
        }
    }

    @Test void onBehalfOfConfigurationValidatesAndPersistsWithoutTrimming() throws Exception {
        assertTrue(call("GET", "/api/config", null).body.has("onBehalfOfCompId"));
        assertEquals("", call("GET", "/api/config", null).body.path("onBehalfOfCompId").asText());
        assertFalse(call("GET", "/api/dictionary", null).body.path("fields").path("115").path("editable").asBoolean());
        for (String invalid : List.of("null", "115", "true", "[]", "{}", "\"FIRM ONE\"", "\" FIRM\"", "\"FIRM/ONE\"", "\"FIRM\\nONE\"", "\"" + "x".repeat(1025) + "\"")) {
            assertEquals(400, call("PUT", "/api/config", "{\"onBehalfOfCompId\":" + invalid + "}").code, invalid);
            assertEquals("", call("GET", "/api/config", null).body.path("onBehalfOfCompId").asText());
        }
        String maximum = "x".repeat(1024);
        assertEquals(200, call("PUT", "/api/config", JSON.createObjectNode().put("onBehalfOfCompId", maximum).toString()).code);
        assertEquals(maximum, call("GET", "/api/config", null).body.path("onBehalfOfCompId").asText());
        assertEquals(200, call("PUT", "/api/config", "{\"onBehalfOfCompId\":\"Firm_1.co-2\"}").code);
        service.close();
        service = new FixEngineService(temporary.resolve("service"));
        service.startHttp(0);
        assertEquals("Firm_1.co-2", call("GET", "/api/config", null).body.path("onBehalfOfCompId").asText());
        try (var database = java.sql.DriverManager.getConnection("jdbc:sqlite:" + temporary.resolve("service/pabumo.db"));
             var statement = database.createStatement();
             var row = statement.executeQuery("SELECT payload FROM app_config WHERE id=1")) {
            assertTrue(row.next());
            assertEquals("Firm_1.co-2", JSON.readTree(row.getString(1)).path("onBehalfOfCompId").asText());
        }
        assertEquals(200, call("PUT", "/api/config", "{\"onBehalfOfCompId\":\"\"}").code);
        assertEquals("", call("GET", "/api/config", null).body.path("onBehalfOfCompId").asText());
        service.close();
        ObjectNode olderConfig;
        try (SQLiteStore storage = new SQLiteStore(temporary.resolve("service"), JSON.createObjectNode())) {
            olderConfig = storage.configuration();
            olderConfig.remove("onBehalfOfCompId");
            olderConfig.put("senderCompId", "SUB-SENDER").put("targetCompId", "SUB-TARGET")
                    .put("senderSubId", "SUB-SUB-S").put("targetSubId", "SUB-SUB-T").put("port", 19876);
            storage.saveConfiguration(olderConfig);
        }
        service = new FixEngineService(temporary.resolve("service"));
        service.startHttp(0);
        JsonNode upgraded = call("GET", "/api/config", null).body;
        assertTrue(upgraded.has("onBehalfOfCompId"));
        assertEquals("", upgraded.path("onBehalfOfCompId").asText());
        olderConfig.fields().forEachRemaining(entry -> assertEquals(entry.getValue(), upgraded.get(entry.getKey()), "Older SQLite configuration must retain " + entry.getKey()));
    }

    @Test void onBehalfOfRoutesNewApplicationMessagesAndPreservesOriginalReplayHeaders() throws Exception {
        int port = freePort();
        configure(port);
        try (FixPeer peer = new FixPeer(port)) {
            peer.start();
            assertEquals(200, action("start").code);
            await(() -> loggedOn() && peer.loggedOn());
            assertEquals(200, submit("ROUTING-BLANK", "EUR/USD").code);
            await(() -> "quoted".equals(request("ROUTING-BLANK").path("status").asText()));
            Message blank = peer.messages("R", "ROUTING-BLANK").getFirst();
            assertFalse(blank.getHeader().isSetField(115));
            assertEquals(200, action("stop").code);
            await(() -> !peer.loggedOn());
            assertEquals(200, call("PUT", "/api/config", "{\"onBehalfOfCompId\":\"FIRM-A\"}").code);
            assertEquals(200, action("start").code);
            await(() -> loggedOn() && peer.loggedOn());
            assertEquals(409, call("PUT", "/api/config", "{\"onBehalfOfCompId\":\"FIRM-B\"}").code);
            assertEquals(200, submit("ROUTING-A", "EUR/USD").code);
            await(() -> "quoted".equals(request("ROUTING-A").path("status").asText()));
            Message original = peer.messages("R", "ROUTING-A").getFirst();
            assertEquals("FIRM-A", original.getHeader().getString(115));
            assertEquals("PABUMO", original.getHeader().getString(49));
            assertEquals("COUNTERPARTY", original.getHeader().getString(56));
            assertEquals(400, call("POST", "/api/messages", "{\"msgType\":\"K\",\"fields\":[{\"tag\":66,\"value\":\"ROUTING-INVALID\"},{\"tag\":115,\"value\":\"OVERRIDE\"}],\"groups\":[]}").code);
            assertEquals(200, call("POST", "/api/messages", "{\"msgType\":\"K\",\"fields\":[{\"tag\":66,\"value\":\"ROUTING-LIST\"}],\"groups\":[]}").code);
            peer.send(FixPeer.request("ROUTING-UNSUPPORTED", "EUR/USD"));
            await(() -> peer.applications.stream().anyMatch(message -> type(message, "K")) && peer.applications.stream().anyMatch(message -> type(message, "j")));
            for (String kind : List.of("R", "K", "j")) {
                assertTrue(peer.inboundWire.stream().anyMatch(raw -> raw.contains("35=" + kind + '\u0001') && raw.contains("115=FIRM-A\u0001")), "Missing header 115 on wire for " + kind);
            }
            assertEquals(200, action("test-request").code);
            await(() -> snapshot().path("status").path("probe").path("receivedAt").isTextual());
            assertEquals(200, action("stop").code);
            await(() -> !peer.loggedOn());
            assertTrue(peer.admin.stream().noneMatch(message -> message.getHeader().isSetField(115)), "Administrative messages must not inherit application routing");
            Map<Path, byte[]> before;
            Path sessions = temporary.resolve("service/sessions");
            try (var files = Files.walk(sessions)) {
                before = files.filter(Files::isRegularFile).collect(java.util.stream.Collectors.toMap(sessions::relativize, path -> {
                    try { return Files.readAllBytes(path); }
                    catch (java.io.IOException failure) { throw new java.io.UncheckedIOException(failure); }
                }));
            }
            assertEquals(200, call("PUT", "/api/config", "{\"onBehalfOfCompId\":\"FIRM-B\"}").code);
            service.close();
            service = new FixEngineService(temporary.resolve("service"));
            service.startHttp(0);
            try (var files = Files.walk(sessions)) {
                assertEquals(before.keySet(), files.filter(Files::isRegularFile).map(sessions::relativize).collect(java.util.stream.Collectors.toSet()));
            }
            for (var entry : before.entrySet()) assertArrayEquals(entry.getValue(), Files.readAllBytes(sessions.resolve(entry.getKey())), "Routing config must not change replay files or sequence state");
            assertEquals("FIRM-B", call("GET", "/api/config", null).body.path("onBehalfOfCompId").asText());
            assertEquals(200, action("start").code);
            await(() -> loggedOn() && peer.loggedOn());
            assertEquals(200, submit("ROUTING-B", "EUR/USD").code);
            await(() -> "quoted".equals(request("ROUTING-B").path("status").asText()));
            assertEquals("FIRM-B", peer.messages("R", "ROUTING-B").getFirst().getHeader().getString(115));
            for (Message sent : List.of(blank, original)) {
                Message resend = new Message();
                resend.getHeader().setString(35, "2");
                resend.setInt(7, sent.getHeader().getInt(34));
                resend.setInt(16, sent.getHeader().getInt(34));
                peer.send(resend);
                String id = sent.getString(131);
                await(() -> peer.inboundWire.stream().anyMatch(raw -> raw.contains("131=" + id + '\u0001') && raw.contains("43=Y\u0001")));
                String replay = peer.inboundWire.stream().filter(raw -> raw.contains("131=" + id + '\u0001') && raw.contains("43=Y\u0001")).findFirst().orElseThrow();
                assertTrue(replay.contains("34=" + sent.getHeader().getInt(34) + '\u0001'));
                assertTrue(replay.contains("122=" + sent.getHeader().getString(52) + '\u0001'));
                assertEquals(sent.getHeader().isSetField(115), replay.contains("\u0001115="));
                if (sent.getHeader().isSetField(115)) assertTrue(replay.contains("115=FIRM-A\u0001"));
                assertFalse(replay.contains("115=FIRM-B\u0001"));
            }
            assertTrue(peer.admin.stream().noneMatch(message -> message.getHeader().isSetField(115)));
            assertTrue(loggedOn());
        }
    }

    @Test void httpBoundaryRejectsCrossOriginAndMalformedBodiesWithoutChangingConfiguration() throws Exception {
        HttpRequest foreign = HttpRequest.newBuilder(uri("/api/config"))
                .header("Origin", "https://untrusted.example").header("Content-Type", "application/json")
                .PUT(HttpRequest.BodyPublishers.ofString("{\"host\":\"other.example\"}")).build();
        assertEquals(403, client.send(foreign, HttpResponse.BodyHandlers.ofString()).statusCode());
        HttpRequest wrongType = HttpRequest.newBuilder(uri("/api/config"))
                .header("Content-Type", "text/plain")
                .PUT(HttpRequest.BodyPublishers.ofString("{\"host\":\"other.example\"}")).build();
        assertEquals(415, client.send(wrongType, HttpResponse.BodyHandlers.ofString()).statusCode());
        assertEquals(400, call("PUT", "/api/config", "{").code);
        assertEquals(400, call("PUT", "/api/config", "[]").code);
        assertEquals(400, call("PUT", "/api/config", "{\"unknownSetting\":true}").code);
        assertEquals("PABUMO", call("GET", "/api/config", null).body.path("senderCompId").asText());
    }

    @Test void unavailableCounterpartyStaysConnectingAndCannotCreateFakeRequestsOrHeartbeats() throws Exception {
        configure(freePort());
        assertEquals(200, action("start").code);
        assertTrue(snapshot().path("status").path("running").asBoolean());
        assertFalse(loggedOn());
        assertEquals("connecting", snapshot().path("status").path("state").asText());
        assertEquals(409, call("POST", "/api/quote-requests", "{\"instruments\":[{\"symbol\":\"EUR/USD\"}]}").code);
        assertEquals(409, action("test-request").code);
        assertTrue(snapshot().path("requests").isEmpty());
        assertTrue(snapshot().path("status").path("lastInboundHeartbeatAt").isNull());
        assertEquals(200, action("stop").code);
        assertFalse(snapshot().path("status").path("running").asBoolean());
    }

    @Test void incomingQuoteRequestsAreUnsupportedAndBusinessRejectsDoNotLoop() throws Exception {
        int port = freePort();
        configure(port);
        try (FixPeer peer = new FixPeer(port)) {
            peer.start();
            action("start");
            await(() -> loggedOn() && peer.loggedOn());
            peer.send(FixPeer.request("INBOUND-UNSUPPORTED", "EUR/USD", "GBP/USD"));
            await(() -> peer.applications.stream().anyMatch(message -> type(message, "j")));
            Message reject = peer.applications.stream().filter(message -> type(message, "j")).findFirst().orElseThrow();
            assertEquals("R", reject.getString(372));
            assertEquals(3, reject.getInt(380));
            assertTrue(peer.applications.stream().noneMatch(message -> type(message, "S") || type(message, "AG")));
            assertTrue(snapshot().path("requests").isEmpty());
            Message passive = new Message();
            passive.getHeader().setString(35, "j");
            passive.setString(372, "R");
            passive.setInt(380, 3);
            passive.setString(58, "Counterparty does not support this message");
            int before = peer.applications.size();
            peer.send(passive);
            await(() -> snapshot().path("events").findValuesAsText("raw").stream().anyMatch(raw -> raw.contains("35=j|") && raw.contains("Counterparty does not support")));
            assertEquals(200, action("test-request").code);
            await(() -> snapshot().path("status").path("probe").path("receivedAt").isTextual());
            assertEquals(before, peer.applications.size(), "Incoming BusinessMessageReject must not cause a reject loop");
            assertTrue(snapshot().path("requests").isEmpty());
            assertTrue(loggedOn());
        }
    }

    @Test void initiatorSendsRealGroupsAggregatesQuotesAndValidatesUserFields() throws Exception {
        int port = freePort();
        configure(port);
        assertEquals(409, call("POST", "/api/quote-requests", "{\"instruments\":[{\"symbol\":\"EUR/USD\"}]}").code);
        try (FixPeer peer = new FixPeer(port)) {
            peer.answerQuotes = true;
            peer.start();
            action("start");
            await(() -> loggedOn() && peer.loggedOn());
            for (String instruments : List.of(
                    "[{\"symbol\":\"EUR/USD\",\"side\":\"3\"}]",
                    "[{\"symbol\":\"EUR/USD\",\"quantity\":\"0\"}]",
                    "[{\"symbol\":\"EUR/USD\",\"quantity\":\"NaN\"}]",
                    "[{\"symbol\":\"EUR/USD\",\"currency\":\"usd\"}]",
                    "[{\"symbol\":\"EUR/USD\"},{\"symbol\":\"EUR/USD\"}]",
                    "[]")) {
                assertEquals(400, call("POST", "/api/quote-requests", "{\"instruments\":" + instruments + "}").code, instruments);
            }
            assertTrue(peer.applications.isEmpty());
            Reply sent = call("POST", "/api/quote-requests", """
                    {"quoteReqId":"OUTBOUND","instruments":[{"symbol":"EUR/USD","side":"1","quantity":"250.50000000000000000001","currency":"USD"},{"symbol":"GBP/USD"}]}
                    """);
            assertEquals(200, sent.code);
            await(() -> peer.messages("R", "OUTBOUND").size() == 1);
            Message outgoing = peer.messages("R", "OUTBOUND").getFirst();
            assertEquals(2, outgoing.getInt(146));
            Group one = outgoing.getGroup(1, new Group(146, 55));
            assertEquals("0", one.getString(537));
            assertEquals("1", one.getString(54));
            assertEquals("250.50000000000000000001", one.getString(38));
            assertEquals("USD", one.getString(15));
            Group two = outgoing.getGroup(2, new Group(146, 55));
            assertFalse(two.isSetField(54));
            assertFalse(two.isSetField(38));
            await(() -> "quoted".equals(request("OUTBOUND").path("status").asText()));
            assertEquals(2, request("OUTBOUND").path("quotes").size());
            assertEquals("PEER-OUTBOUND-EUR/USD", request("OUTBOUND").path("quotes").get(0).path("quoteId").asText());

            Reply generated = call("POST", "/api/quote-requests", "{\"instruments\":[{\"symbol\":\"EUR/USD\"}]}");
            assertEquals(200, generated.code);
            String generatedId = generated.body.path("requests").get(0).path("quoteReqId").asText();
            assertFalse(generatedId.isBlank());
            await(() -> peer.messages("R", generatedId).size() == 1 && "quoted".equals(request(generatedId).path("status").asText()));
            Group minimal = peer.messages("R", generatedId).getFirst().getGroup(1, new Group(146, 55));
            assertEquals("EUR/USD", minimal.getString(55));
            assertEquals("0", minimal.getString(537));
            assertFalse(minimal.isSetField(54));
            assertFalse(minimal.isSetField(38));
            assertFalse(minimal.isSetField(15));
            peer.bid = "-1.00000000000000000001";
            peer.offer = "0.00000000000000000000";
            assertEquals(200, submit("PRECISION", "EUR/USD").code);
            await(() -> "quoted".equals(request("PRECISION").path("status").asText()));
            assertEquals("-1.00000000000000000001", request("PRECISION").path("quotes").get(0).path("bid").asText());
            assertEquals("0.00000000000000000000", request("PRECISION").path("quotes").get(0).path("offer").asText());
            assertEquals(200, call("POST", "/api/quote-requests", "{\"quoteReqId\":\"UNKNOWN\",\"instruments\":[{\"symbol\":\"EUR/USD\"},{\"symbol\":\"UNKNOWN\"}]}").code);
            await(() -> "rejected".equals(request("UNKNOWN").path("status").asText()));
            assertEquals("1", request("UNKNOWN").path("rejectionReason").asText());
            assertTrue(request("UNKNOWN").path("quotes").isEmpty());
            assertEquals("UNKNOWN", peer.messages("R", "UNKNOWN").getFirst().getGroup(2, new Group(146, 55)).getString(55));
            peer.rejectQuotes = true;
            assertEquals(200, call("POST", "/api/quote-requests", "{\"quoteReqId\":\"REFUSED\",\"instruments\":[{\"symbol\":\"EUR/USD\"}]}").code);
            await(() -> "rejected".equals(request("REFUSED").path("status").asText()));
            assertEquals("99", request("REFUSED").path("rejectionReason").asText());
            assertEquals("Counterparty test rejection", request("REFUSED").path("text").asText());
        }
    }

    @Test void heartbeatProbeLogoutReconnectAndRepeatedStartStopKeepSequenceState() throws Exception {
        int port = freePort();
        configure(port);
        try (FixPeer peer = new FixPeer(port)) {
            peer.start();
            action("start");
            await(() -> loggedOn());
            await(() -> snapshot().path("status").path("lastInboundHeartbeatAt").isTextual()
                    && snapshot().path("status").path("lastOutboundHeartbeatAt").isTextual());
            assertEquals(200, action("test-request").code);
            await(() -> snapshot().path("status").path("probe").path("receivedAt").isTextual());
            String probeId = snapshot().path("status").path("probe").path("id").asText();
            assertFalse(probeId.isBlank());
            assertTrue(peer.admin.stream().anyMatch(message -> {
                try { return "1".equals(message.getHeader().getString(35)) && probeId.equals(message.getString(112)); }
                catch (Exception ignored) { return false; }
            }));
            assertEquals(409, call("PUT", "/api/config", "{\"host\":\"other.example\"}").code);
            assertEquals(409, call("POST", "/api/session/reset", "{\"confirmed\":true}").code);
            int before = snapshot().path("status").path("senderSequence").asInt();
            int logons = peer.logons.get();
            peer.disconnect();
            await(() -> peer.logons.get() > logons && loggedOn());
            assertTrue(snapshot().path("status").path("senderSequence").asInt() > before);
            action("logout");
            await(() -> !loggedOn() && peer.logouts.get() > 0);
            assertTrue(snapshot().path("status").path("running").asBoolean());
            int loggedOutCount = peer.logons.get();
            Thread.sleep(1400);
            assertEquals(loggedOutCount, peer.logons.get(), "Explicit logout must suspend reconnect");
            action("logon");
            await(() -> loggedOn() && peer.logons.get() > loggedOutCount);
            for (int i = 0; i < 2; i++) {
                int sequence = snapshot().path("status").path("senderSequence").asInt();
                assertEquals(200, action("stop").code);
                assertFalse(snapshot().path("status").path("running").asBoolean());
                assertEquals(200, action("start").code);
                await(() -> loggedOn());
                assertTrue(snapshot().path("status").path("senderSequence").asInt() > sequence);
            }
            action("stop");
            assertEquals(400, call("POST", "/api/session/reset", "{\"confirmed\":false}").code);
            assertEquals(200, call("POST", "/api/session/reset", "{\"confirmed\":true}").code);
            try (var paths = Files.walk(temporary.resolve("service"))) {
                for (Path file : paths.filter(Files::isRegularFile).toList()) {
                    Set<PosixFilePermission> permissions = Files.getPosixFilePermissions(file);
                    assertFalse(permissions.contains(PosixFilePermission.GROUP_READ), file.toString());
                    assertFalse(permissions.contains(PosixFilePermission.OTHERS_READ), file.toString());
                }
            }
        }
    }

    @Test void malformedFixRequestsAreRejectedBySessionWithoutCreatingApplicationRequest() throws Exception {
        int port = freePort();
        configure(port);
        try (FixPeer peer = new FixPeer(port)) {
            action("start");
            peer.start();
            await(() -> loggedOn());
            peer.send(FixPeer.request(null, "EUR/USD"));
            await(() -> peer.admin.stream().anyMatch(message -> {
                try { return "3".equals(message.getHeader().getString(35)) && message.getInt(371) == 131; }
                catch (Exception ignored) { return false; }
            }));
            assertTrue(snapshot().path("requests").isEmpty());
            assertTrue(loggedOn());
        }
    }

    @Test void completedRequestAndTrafficHistoriesRemainBounded() throws Exception {
        int port = freePort();
        configure(port);
        try (FixPeer peer = new FixPeer(port)) {
            action("start");
            peer.start();
            await(() -> loggedOn());
            for (int i = 0; i < 260; i++) assertEquals(200, submit("HISTORY-" + i, "EUR/USD").code);
            await(() -> "quoted".equals(request("HISTORY-259").path("status").asText()));
            JsonNode snapshot = snapshot();
            assertEquals(200, snapshot.path("requests").size());
            assertEquals(500, snapshot.path("events").size());
            assertEquals("HISTORY-259", snapshot.path("requests").get(0).path("quoteReqId").asText());
            assertTrue(request("HISTORY-0").isEmpty());
            assertTrue(snapshot.path("events").findValuesAsText("raw").stream().noneMatch(raw -> raw.contains("131=HISTORY-0|")));
        }
    }

    @Test void pendingRequestsAreNeverSilentlyEvictedAtHistoryCapacity() throws Exception {
        int port = freePort();
        configure(port);
        try (FixPeer peer = new FixPeer(port)) {
            peer.answerQuotes = false;
            peer.start();
            action("start");
            await(() -> loggedOn());
            for (int i = 0; i < 200; i++) assertEquals(200, submit("PENDING-" + i, "EUR/USD").code);
            await(() -> peer.messages("R", "PENDING-199").size() == 1);
            assertEquals(409, submit("OVER-CAPACITY", "EUR/USD").code);
            assertEquals(200, snapshot().path("requests").size());
            assertTrue(peer.messages("R", "OVER-CAPACITY").isEmpty());
            for (int i = 0; i < 200; i++) assertEquals("sent", request("PENDING-" + i).path("status").asText());
        }
    }

    @Test void peerRequestedSequenceResetCannotDeleteExistingReplayState() throws Exception {
        int port = freePort();
        configure(port);
        try (FixPeer peer = new FixPeer(port)) {
            peer.start();
            action("start");
            await(() -> loggedOn());
            assertEquals(200, submit("BEFORE-RESET", "EUR/USD").code);
            await(() -> "quoted".equals(request("BEFORE-RESET").path("status").asText()));
            action("stop");
            int before = snapshot().path("status").path("senderSequence").asInt();
            Path replay;
            try (var files = Files.walk(temporary.resolve("service"))) {
                replay = files.filter(path -> path.getFileName().toString().endsWith(".body")).findFirst().orElseThrow();
            }
            assertTrue(Files.readString(replay).contains("131=BEFORE-RESET\u0001"));
            peer.resetLogon = true;
            action("start");
            await(() -> snapshot().path("events").findValuesAsText("raw").stream().anyMatch(raw -> raw.contains("35=A|") && raw.contains("141=Y|")));
            await(() -> snapshot().path("events").findValuesAsText("raw").stream().anyMatch(raw -> raw.contains("35=5|")));
            assertFalse(loggedOn());
            assertTrue(snapshot().path("status").path("senderSequence").asInt() >= before);
            assertTrue(Files.readString(replay).contains("131=BEFORE-RESET\u0001"));
        }
    }

    @Test void serviceRecreationRestoresSequencesAndReplaysPersistedRequestsWithPossDup() throws Exception {
        int port = freePort();
        configure(port);
        assertEquals(200, call("PUT", "/api/config", "{\"username\":\"disk-check\",\"password\":\"never-save-live-logon-secret\"}").code);
        try (FixPeer peer = new FixPeer(port)) {
            peer.expectedUsername = "disk-check";
            peer.expectedPassword = "never-save-live-logon-secret";
            peer.start();
            action("start");
            await(() -> loggedOn());
            assertTrue(peer.admin.stream().anyMatch(message -> {
                try { return "A".equals(message.getHeader().getString(35)) && "never-save-live-logon-secret".equals(message.getString(554)); }
                catch (Exception ignored) { return false; }
            }));
            assertFalse(snapshot().toString().contains("never-save-live-logon-secret"));
            assertEquals(200, call("POST", "/api/quote-requests", "{\"quoteReqId\":\"PERSISTED\",\"instruments\":[{\"symbol\":\"EUR/USD\"}]}").code);
            await(() -> peer.messages("R", "PERSISTED").size() == 1);
            await(() -> "quoted".equals(request("PERSISTED").path("status").asText()));
            Message original = peer.messages("R", "PERSISTED").getFirst();
            int sequence = original.getHeader().getInt(34);
            String sendingTime = original.getHeader().getString(52);
            int nextSequence = snapshot().path("status").path("senderSequence").asInt();
            try (var files = Files.walk(temporary.resolve("service"))) {
                List<Path> stores = files.filter(Files::isRegularFile).filter(path -> !path.getFileName().toString().equals("config.json")).toList();
                assertTrue(stores.stream().anyMatch(path -> path.getFileName().toString().endsWith(".body")));
                assertTrue(stores.stream().anyMatch(path -> path.getFileName().toString().endsWith(".senderseqnums")));
                assertTrue(stores.stream().anyMatch(path -> path.getFileName().toString().endsWith(".targetseqnums")));
                for (Path store : stores) {
                    Set<PosixFilePermission> permissions = Files.getPosixFilePermissions(store);
                    assertFalse(permissions.contains(PosixFilePermission.GROUP_READ), store.toString());
                    assertFalse(permissions.contains(PosixFilePermission.OTHERS_READ), store.toString());
                    assertFalse(new String(Files.readAllBytes(store), java.nio.charset.StandardCharsets.ISO_8859_1).contains("never-save-live-logon-secret"), store.toString());
                }
            }
            int logons = peer.logons.get();
            service.close();
            service = new FixEngineService(temporary.resolve("service"));
            service.startHttp(0);
            assertEquals(port, call("GET", "/api/config", null).body.path("port").asInt());
            assertFalse(call("GET", "/api/config", null).body.path("hasPassword").asBoolean());
            assertEquals(200, call("PUT", "/api/config", "{\"password\":\"never-save-live-logon-secret\"}").code);
            assertEquals(200, action("start").code);
            await(() -> loggedOn() && peer.logons.get() > logons);
            assertTrue(snapshot().path("status").path("senderSequence").asInt() > nextSequence);

            Message resend = new Message();
            resend.getHeader().setString(35, "2");
            resend.setInt(7, sequence);
            resend.setInt(16, sequence);
            peer.send(resend);
            await(() -> peer.inboundWire.stream().anyMatch(raw -> raw.contains("131=PERSISTED\u0001")
                    && raw.contains("43=Y\u0001") && raw.contains("122=" + sendingTime + "\u0001")));
            String replay = peer.inboundWire.stream().filter(raw -> raw.contains("131=PERSISTED\u0001") && raw.contains("43=Y\u0001")).findFirst().orElseThrow();
            assertTrue(replay.contains("34=" + sequence + "\u0001"));
            assertTrue(replay.contains("146=1\u000155=EUR/USD\u0001"));
        }
    }

    @Test void invalidLogonCredentialsAndCompIdsNeverEstablishSessionAndSecretsAreRedacted() throws Exception {
        int port = freePort();
        configure(port);
        assertEquals(200, call("PUT", "/api/config", "{\"username\":\"tester\",\"password\":\"incorrect-logon-secret\"}").code);
        try (FixPeer peer = new FixPeer(port)) {
            peer.expectedUsername = "tester";
            peer.expectedPassword = "expected-secret";
            peer.start();
            action("start");
            await(() -> peer.logonAttempts.get() > 0);
            await(() -> snapshot().path("events").findValuesAsText("raw").stream().anyMatch(raw -> raw.contains("35=5|")));
            assertFalse(loggedOn());
            assertEquals(0, peer.logons.get());
            assertFalse(snapshot().toString().contains("incorrect-logon-secret"));
            assertTrue(snapshot().path("requests").isEmpty());
            action("stop");
            assertEquals(200, call("PUT", "/api/config", "{\"senderCompId\":\"WRONG-SENDER\",\"password\":\"expected-secret\"}").code);
            action("start");
            await(() -> snapshot().path("events").findValuesAsText("raw").stream().anyMatch(raw -> raw.contains("35=A|") && raw.contains("49=WRONG-SENDER|")));
            Thread.sleep(1400);
            assertFalse(loggedOn());
            assertEquals(0, peer.logons.get());
            assertFalse(snapshot().toString().contains("expected-secret"));
        }
    }

    @Test void sseStartsWithActualSnapshotAndHandlesClientDisconnect() throws Exception {
        HttpRequest request = HttpRequest.newBuilder(uri("/api/events")).GET().build();
        HttpResponse<java.io.InputStream> response = client.send(request, HttpResponse.BodyHandlers.ofInputStream());
        assertEquals(200, response.statusCode());
        assertTrue(response.headers().firstValue("content-type").orElse("").startsWith("text/event-stream"));
        try (BufferedReader stream = new BufferedReader(new InputStreamReader(response.body()))) {
            assertEquals("event: snapshot", stream.readLine());
            String data = stream.readLine();
            assertTrue(data.startsWith("data: "));
            JsonNode initial = JSON.readTree(data.substring(6));
            assertEquals(snapshot().path("status").path("state"), initial.path("status").path("state"));
            assertEquals(200, call("PUT", "/api/config", "{\"heartbeatInterval\":31}").code);
            String line;
            do { line = stream.readLine(); } while (line != null && !line.startsWith("data: "));
            assertNotNull(line);
            assertEquals(31, JSON.readTree(line.substring(6)).path("config").path("heartbeatInterval").asInt());
        }
        assertEquals(200, call("PUT", "/api/config", "{\"heartbeatInterval\":32}").code);
    }

    @Test void resetSseConnectionRemovesSubscriberWithoutReportingAnEngineFailure() throws Exception {
        var subscribers = subscriberQueues();
        try (Socket socket = new Socket("127.0.0.1", service.httpPort())) {
            socket.setSoTimeout(3000);
            socket.getOutputStream().write(("GET /api/events HTTP/1.1\r\nHost: 127.0.0.1:"
                    + service.httpPort() + "\r\n\r\n").getBytes(java.nio.charset.StandardCharsets.US_ASCII));
            socket.getOutputStream().flush();
            BufferedReader reader = new BufferedReader(new InputStreamReader(socket.getInputStream()));
            String line;
            do { line = reader.readLine(); } while (line != null && !line.equals("event: snapshot"));
            assertEquals("event: snapshot", line);
            await(() -> subscribers.size() == 1);
            socket.setSoLinger(true, 0);
        }
        assertEquals(200, call("PUT", "/api/config", "{\"heartbeatInterval\":31}").code);
        await(subscribers::isEmpty);
        assertTrue(snapshot().path("status").path("error").isNull());
        assertTrue(snapshot().path("events").findValuesAsText("raw").stream()
                .noneMatch(value -> value.startsWith("Command failed:")));
    }

    @Test void configurationStorageFailureStillReportsARealCommandError() throws Exception {
        try (var database = java.sql.DriverManager.getConnection("jdbc:sqlite:" + temporary.resolve("service/pabumo.db"));
             var statement = database.createStatement()) {
            statement.execute("CREATE TRIGGER prevent_config_save BEFORE UPDATE ON app_config BEGIN SELECT RAISE(ABORT, 'test fixture'); END");
        }
        Reply result = call("PUT", "/api/config", "{\"heartbeatInterval\":31}");
        assertEquals(503, result.code);
        assertTrue(result.body.path("error").asText().startsWith("Engine command failed:"));
        assertTrue(snapshot().path("status").path("error").isTextual());
        assertTrue(snapshot().path("events").findValuesAsText("raw").stream()
                .anyMatch(value -> value.startsWith("Command failed:")));
        assertEquals(30, call("GET", "/api/config", null).body.path("heartbeatInterval").asInt());
    }

    @Test void slowSseSubscriberCoalescesUpdatesInOneBoundedSlot() throws Exception {
        HttpResponse<java.io.InputStream> stream = client.send(HttpRequest.newBuilder(uri("/api/events")).GET().build(), HttpResponse.BodyHandlers.ofInputStream());
        assertEquals(200, stream.statusCode());
        var subscribers = subscriberQueues();
        await(() -> subscribers.size() == 1);
        var queue = subscribers.iterator().next();
        assertEquals(1, queue.size() + queue.remainingCapacity());
        var notify = FixEngineService.class.getDeclaredMethod("changed");
        notify.setAccessible(true);
        assertTimeout(Duration.ofSeconds(2), () -> {
            for (int i = 0; i < 20_000; i++) notify.invoke(service);
        });
        assertTrue(queue.size() <= 1, "A slow stream must retain only one notification regardless of update count");
        assertEquals(200, call("PUT", "/api/config", "{\"heartbeatInterval\":31}").code);
        stream.body().close();
    }

    @Test void serviceShutdownCompletesOpenSseResponseWithoutTruncatingItsBody() throws Exception {
        HttpResponse<java.io.InputStream> stream = client.send(HttpRequest.newBuilder(uri("/api/events")).GET().build(), HttpResponse.BodyHandlers.ofInputStream());
        assertEquals(200, stream.statusCode());
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(stream.body(), StandardCharsets.UTF_8))) {
            assertEquals("event: snapshot", reader.readLine());
            assertTrue(reader.readLine().startsWith("data: "));
            assertEquals("", reader.readLine());
            service.close();
            assertTimeoutPreemptively(Duration.ofSeconds(5), () -> {
                while (reader.readLine() != null) { /* Read through the final HTTP chunk to clean EOF. */ }
            });
        }
        assertTrue(subscriberQueues().isEmpty());
        assertFalse(service.snapshot().path("status").path("running").asBoolean());
        assertEquals(-1, service.httpPort());
    }

    @Test @Timeout(60) void initiatorTlsRequiresTrustedCertificateAndMatchingHostname() throws Exception {
        TlsFixture tls = new TlsFixture(temporary.resolve("tls"));
        int port = freePort();
        configure(port);
        configureTls(tls.trustStore("server"), null);
        try (FixPeer peer = new FixPeer(port, tls.serverSettings("server", false))) {
            peer.answerQuotes = true;
            peer.start();
            assertEquals(200, action("start").code);
            await(() -> loggedOn() && peer.loggedOn());
            assertEquals(200, call("POST", "/api/quote-requests", "{\"quoteReqId\":\"TLS\",\"instruments\":[{\"symbol\":\"EUR/USD\"}]}").code);
            await(() -> "quoted".equals(request("TLS").path("status").asText()));
            action("stop");
        }

        port = freePort();
        configure(port);
        configureTls(tls.trustStore("client"), null);
        try (FixPeer peer = new FixPeer(port, tls.serverSettings("server", false))) {
            peer.start();
            assertEquals(200, action("start").code);
            await(() -> !peer.errors.isEmpty() || hasTlsError());
            assertFalse(loggedOn(), "A certificate outside the trust store must not log on");
            assertEquals(0, peer.logons.get());
            action("stop");
        }

        port = freePort();
        configure(port);
        configureTls(tls.trustStore("wrong-host"), null);
        try (FixPeer peer = new FixPeer(port, tls.serverSettings("wrong-host", false))) {
            peer.start();
            assertEquals(200, action("start").code);
            await(() -> !peer.errors.isEmpty() || hasTlsError());
            assertFalse(loggedOn(), "Trusted certificate still must match the configured host");
            assertEquals(0, peer.logons.get());
        }
    }

    @Test @Timeout(60) void initiatorMutualTlsPresentsCertificateRequiredByCounterparty() throws Exception {
        TlsFixture tls = new TlsFixture(temporary.resolve("tls"));
        int port = freePort();
        configure(port);
        configureTls(tls.trustStore("server"), tls.keyStore("client"));
        try (FixPeer peer = new FixPeer(port, tls.serverSettings("server", true))) {
            peer.start();
            assertEquals(200, action("start").code);
            await(() -> loggedOn() && peer.loggedOn());
            assertEquals(200, submit("MTLS", "EUR/USD").code);
            await(() -> "quoted".equals(request("MTLS").path("status").asText()));
            action("stop");
            int previousLogons = peer.logons.get();
            peer.errors.clear();
            configureTls(tls.trustStore("server"), null);
            assertEquals(200, action("start").code);
            await(() -> !peer.errors.isEmpty() || hasTlsError());
            assertFalse(loggedOn(), "A counterparty requiring client authentication must reject a client without a certificate");
            assertEquals(previousLogons, peer.logons.get());
        }
    }


    @ParameterizedTest @ValueSource(booleans = {false, true})
    void currentProfilesPreserveIdentityCountersAndReplayAcrossRestart(boolean unscoped) throws Exception {
        Path data = temporary.resolve("service");
        int port = freePort();
        ObjectNode savedConfig = JSON.createObjectNode().put("host", "localhost").put("port", port)
                .put("senderCompId", "SAVED-SENDER").put("targetCompId", "SAVED-PEER")
                .put("senderSubId", "SUB-S").put("targetSubId", "SUB-T").put("heartbeatInterval", 1);
        assertEquals(200, call("PUT", "/api/config", savedConfig.toString()).code);
        String profileId = snapshot().path("activeProfile").path("id").asText();
        service.close();
        if (unscoped) {
            try (var database = java.sql.DriverManager.getConnection("jdbc:sqlite:" + data.resolve("pabumo.db"));
                 var statement = database.prepareStatement("UPDATE config_profiles SET legacy_store=1 WHERE id=?")) {
                statement.setString(1, profileId); statement.executeUpdate();
            }
        }
        SessionID oldIdentity = new SessionID("FIX.4.4", "SAVED-SENDER", "SUB-S", "", "SAVED-PEER", "SUB-T", "", "");
        Path base = data.resolve("sessions");
        if (!unscoped) base = base.resolve("profiles").resolve(profileId);
        Path oldStore = base.resolve(HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                .digest(oldIdentity.toString().getBytes(StandardCharsets.UTF_8))));
        Files.createDirectories(oldStore);
        String settingsText = "[DEFAULT]\nFileStorePath=" + oldStore + "\n[SESSION]\nBeginString=FIX.4.4\nSenderCompID=SAVED-SENDER\nSenderSubID=SUB-S\nTargetCompID=SAVED-PEER\nTargetSubID=SUB-T\n";
        SessionSettings settings = new SessionSettings(new java.io.ByteArrayInputStream(settingsText.getBytes(StandardCharsets.UTF_8)));
        var store = new FileStoreFactory(settings).create(oldIdentity);
        Message persisted = FixPeer.request("SAVED-PERSISTED", "EUR/USD");
        persisted.getHeader().setString(8, "FIX.4.4");
        persisted.getHeader().setInt(34, 6);
        persisted.getHeader().setString(49, "SAVED-SENDER");
        persisted.getHeader().setString(50, "SUB-S");
        persisted.getHeader().setString(56, "SAVED-PEER");
        persisted.getHeader().setString(57, "SUB-T");
        persisted.getHeader().setString(52, "20261009-00:00:00.000");
        store.set(6, persisted.toString());
        store.setNextSenderMsgSeqNum(7);
        store.setNextTargetMsgSeqNum(9);
        ((java.io.Closeable) store).close();
        Path persistedBody;
        try (var files = Files.list(oldStore)) {
            persistedBody = files.filter(path -> path.getFileName().toString().endsWith(".body")).findFirst().orElseThrow();
        }
        byte[] originalReplayBytes = Files.readAllBytes(persistedBody);
        service = new FixEngineService(data);
        service.startHttp(0);
        JsonNode migrated = call("GET", "/api/config", null).body;
        assertEquals("", migrated.path("onBehalfOfCompId").asText());
        assertEquals("SAVED-SENDER", migrated.path("senderCompId").asText());
        assertEquals("SAVED-PEER", migrated.path("targetCompId").asText());
        assertEquals("SUB-S", migrated.path("senderSubId").asText());
        assertEquals("SUB-T", migrated.path("targetSubId").asText());
        assertEquals("localhost", migrated.path("host").asText());
        for (String removed : List.of("mode", "responseMode", "prices", "tlsClientAuth")) assertFalse(migrated.has(removed));
        assertEquals(200, call("PUT", "/api/config", "{}").code);
        JsonNode saved;
        try (var database = java.sql.DriverManager.getConnection("jdbc:sqlite:" + data.resolve("pabumo.db"));
             var statement = database.createStatement();
             var row = statement.executeQuery("SELECT payload FROM app_config WHERE id=1")) {
            assertTrue(row.next());
            saved = JSON.readTree(row.getString(1));
        }
        for (String removed : List.of("mode", "responseMode", "prices", "tlsClientAuth")) assertFalse(saved.has(removed));
        service.close();
        service = new FixEngineService(data);
        service.startHttp(0);
        assertEquals("SAVED-SENDER", call("GET", "/api/config", null).body.path("senderCompId").asText());
        assertEquals("SUB-S", call("GET", "/api/config", null).body.path("senderSubId").asText());
        assertEquals("SAVED-PEER", call("GET", "/api/config", null).body.path("targetCompId").asText());
        assertArrayEquals(originalReplayBytes, Files.readAllBytes(persistedBody), "Restart must leave persisted FIX replay bytes intact");
        try (FixPeer peer = new FixPeer(port, Map.of("SenderSubID", "SUB-T", "TargetSubID", "SUB-S"), "SAVED-PEER", "SAVED-SENDER")) {
            peer.start();
            Session counterpart = Session.lookupSession(peer.id);
            counterpart.getStore().setNextSenderMsgSeqNum(9);
            counterpart.getStore().setNextTargetMsgSeqNum(7);
            assertEquals(200, action("start").code);
            await(() -> loggedOn() && peer.loggedOn());
            assertTrue(snapshot().path("status").path("senderSequence").asInt() >= 8);
            assertTrue(snapshot().path("status").path("targetSequence").asInt() >= 10);
            Message resend = new Message();
            resend.getHeader().setString(35, "2");
            resend.setInt(7, 6);
            resend.setInt(16, 6);
            peer.send(resend);
            await(() -> peer.inboundWire.stream().anyMatch(raw -> raw.contains("131=SAVED-PERSISTED\u0001") && raw.contains("43=Y\u0001")));
            String replay = peer.inboundWire.stream().filter(raw -> raw.contains("131=SAVED-PERSISTED\u0001") && raw.contains("43=Y\u0001")).findFirst().orElseThrow();
            assertTrue(replay.contains("34=6\u0001"));
            assertTrue(replay.contains("49=SAVED-SENDER\u0001"));
            assertTrue(replay.contains("50=SUB-S\u0001"));
            assertTrue(replay.contains("56=SAVED-PEER\u0001"));
            assertTrue(replay.contains("57=SUB-T\u0001"));
            assertTrue(replay.contains("122=20261009-00:00:00.000\u0001"));
            try (var files = Files.list(oldStore)) {
                assertTrue(files.anyMatch(path -> path.getFileName().toString().endsWith(".body")));
            }
        }
    }

    private void configureTls(Path trustStore, Path keyStore) {
        ObjectNode config = JSON.createObjectNode().put("tlsEnabled", true)
                .put("tlsTrustStorePath", trustStore.toString()).put("tlsTrustStorePassword", TlsFixture.PASSWORD)
                .put("tlsKeyStorePath", keyStore == null ? "" : keyStore.toString())
                .put("tlsKeyStorePassword", keyStore == null ? "" : TlsFixture.PASSWORD);
        assertEquals(200, call("PUT", "/api/config", config.toString()).code);
    }

    private static Message businessReject(String text) {
        Message response = new Message();
        response.getHeader().setString(35, "j");
        response.setInt(45, 1);
        response.setString(372, "R");
        response.setInt(380, 0);
        response.setString(58, text);
        return response;
    }

    private static void sendPaddedText(FixPeer peer, String text) throws Exception {
        Session session = Session.lookupSession(peer.id);
        String timestamp = java.time.LocalDateTime.now(java.time.ZoneOffset.UTC)
                .format(java.time.format.DateTimeFormatter.ofPattern("yyyyMMdd-HH:mm:ss.SSS"));
        String body = "35=j\u000149=COUNTERPARTY\u000156=PABUMO\u000134=" + session.getExpectedSenderNum()
                + "\u000152=" + timestamp + "\u000145=1\u0001372=R\u0001380=0\u0001000000058=" + text + '\u0001';
        String framed = "8=FIX.4.4\u00019=" + body.length() + '\u0001' + body;
        int checksum = 0;
        for (byte value : framed.getBytes(StandardCharsets.ISO_8859_1)) checksum += value & 0xff;
        assertTrue(session.getResponder().send(framed + "10=%03d\u0001".formatted(checksum % 256)));
        session.getStore().incrNextSenderMsgSeqNum();
    }

    private static void deleteFreshDatabase(Path directory) throws Exception {
        for (String suffix : List.of("", "-journal", "-wal", "-shm")) Files.deleteIfExists(directory.resolve("pabumo.db" + suffix));
    }

    private boolean hasTlsError() {
        return snapshot().path("events").findValuesAsText("raw").stream().anyMatch(value ->
                value.contains("SSLException") || value.contains("SSLHandshakeException") || value.contains("PKIX")
                        || value.contains("CertPath") || value.contains("handshake_failure")
                        || value.contains("certificate_unknown") || value.contains("No subject alternative"));
    }

    @SuppressWarnings("unchecked")
    private Set<java.util.concurrent.ArrayBlockingQueue<Boolean>> subscriberQueues() throws Exception {
        var field = FixEngineService.class.getDeclaredField("subscribers");
        field.setAccessible(true);
        return (Set<java.util.concurrent.ArrayBlockingQueue<Boolean>>) field.get(service);
    }

    private void configure(int port) {
        ObjectNode config = JSON.createObjectNode().put("host", "127.0.0.1").put("port", port)
                .put("senderCompId", "PABUMO").put("targetCompId", "COUNTERPARTY").put("heartbeatInterval", 1);
        assertEquals(200, call("PUT", "/api/config", config.toString()).code);
    }

    private Reply submit(String id, String symbol) {
        ObjectNode body = JSON.createObjectNode().put("quoteReqId", id);
        body.putArray("instruments").addObject().put("symbol", symbol);
        return call("POST", "/api/quote-requests", body.toString());
    }

    private static boolean type(Message message, String type) {
        try { return type.equals(message.getHeader().getString(35)); }
        catch (Exception ignored) { return false; }
    }

    private boolean loggedOn() { return snapshot().path("status").path("loggedOn").asBoolean(); }
    private JsonNode snapshot() { return call("GET", "/api/session", null).body; }
    private JsonNode request(String requestId) {
        for (JsonNode request : snapshot().path("requests")) {
            if (requestId.equals(request.path("quoteReqId").asText())) return request;
        }
        return JSON.createObjectNode();
    }
    private Reply action(String name) { return call("POST", "/api/session/" + name, "{}"); }
    private URI uri(String route) { return URI.create("http://127.0.0.1:" + service.httpPort() + route); }

    private Reply call(String method, String route, String body) {
        try {
            HttpRequest.Builder request = HttpRequest.newBuilder(uri(route)).timeout(Duration.ofSeconds(8));
            if (body != null) request.header("Content-Type", "application/json");
            request.method(method, body == null ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofString(body));
            HttpResponse<String> result = client.send(request.build(), HttpResponse.BodyHandlers.ofString());
            return new Reply(result.statusCode(), JSON.readTree(result.body()));
        } catch (Exception e) { throw new IllegalStateException(method + " " + route, e); }
    }

    static int freePort() throws Exception {
        try (ServerSocket socket = new ServerSocket(0, 1, InetAddress.getLoopbackAddress())) { return socket.getLocalPort(); }
    }

    static void await(CheckedCondition condition) throws Exception {
        long deadline = System.nanoTime() + Duration.ofSeconds(10).toNanos();
        while (System.nanoTime() < deadline) {
            if (condition.get()) return;
            Thread.sleep(25);
        }
        assertTrue(condition.get(), "Condition did not become true within 10 seconds");
    }
    interface CheckedCondition { boolean get() throws Exception; }
    record Reply(int code, JsonNode body) {}
}
