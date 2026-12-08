package pabumo;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.io.TempDir;
import quickfix.Group;
import quickfix.Message;
import quickfix.Session;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

import static pabumo.FixEngineIntegrationTest.await;
import static pabumo.FixEngineIntegrationTest.freePort;
import static org.junit.jupiter.api.Assertions.*;

@Timeout(30)
class MessageBuilderIntegrationTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    @TempDir Path temporary;
    private FixEngineService service;
    private final HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3)).build();

    @BeforeEach void open() throws Exception {
        service = new FixEngineService(temporary.resolve("service"));
        service.startHttp(0);
    }

    @AfterEach void close() { if (service != null) service.close(); }

    @Test void dictionaryExposesAllApplicationTypesAndContextualFieldsWithoutPollingItInSnapshots() throws Exception {
        Reply reply = call("GET", "/api/dictionary", null);
        assertEquals(200, reply.code);
        JsonNode dictionary = reply.body;
        assertEquals("FIX.4.4", dictionary.path("version").asText());
        assertEquals(85, dictionary.path("messages").size());
        Set<String> types = new HashSet<>();
        for (JsonNode message : dictionary.path("messages")) {
            assertTrue(types.add(message.path("msgType").asText()), "Duplicate message metadata");
            assertFalse(message.path("name").asText().isEmpty());
            assertTrue(message.path("members").isArray());
        }
        assertTrue(types.containsAll(Set.of("R", "K", "D", "i", "BE", "BF", "N")));
        assertTrue(types.stream().noneMatch(Set.of("0", "1", "2", "3", "4", "5", "A")::contains));
        try (var xml = MessageBuilderIntegrationTest.class.getResourceAsStream("/FIX44.xml")) {
            var definitions = javax.xml.parsers.DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(xml).getElementsByTagName("message");
            Set<String> packagedTypes = new HashSet<>();
            for (int i = 0; i < definitions.getLength(); i++) {
                var definition = (org.w3c.dom.Element) definitions.item(i);
                if (definition.getAttribute("msgcat").equals("app")) {
                    packagedTypes.add(definition.getAttribute("msgtype"));
                    assertEquals(definition.getAttribute("name"), definition(dictionary, definition.getAttribute("msgtype")).path("name").asText());
                }
            }
            assertEquals(packagedTypes, types, "Catalog must expose every packaged FIX 4.4 application type");
        }
        assertEquals("SecurityDesc", dictionary.path("fields").path("107").path("name").asText());
        assertEquals("STRING", dictionary.path("fields").path("107").path("type").asText());
        assertEquals("QTY", dictionary.path("fields").path("38").path("type").asText());
        assertEquals("MULTIPLEVALUESTRING", dictionary.path("fields").path("18").path("type").asText());
        assertFalse(dictionary.path("fields").path("355").path("editable").asBoolean());
        assertFalse(dictionary.path("fields").path("354").path("editable").asBoolean());
        assertFalse(dictionary.path("fields").path("73").path("editable").asBoolean());
        assertFalse(dictionary.path("fields").path("146").path("editable").asBoolean());
        assertTrue(dictionary.path("fields").path("82").path("editable").asBoolean());
        assertEquals("NUMINGROUP", dictionary.path("fields").path("82").path("type").asText());
        assertTrue(member(definition(dictionary, "N").path("members"), "field", 82).path("required").asBoolean());
        assertTrue(member(definition(dictionary, "N").path("members"), "group", 73).path("required").asBoolean());
        assertTrue(dictionary.path("fields").path("554").path("sensitive").asBoolean());
        JsonNode quote = definition(dictionary, "R");
        assertFalse(scopeTags(dictionary, quote.path("members")).contains(107));
        JsonNode related = member(quote.path("members"), "group", 146);
        assertTrue(related.path("required").asBoolean());
        assertEquals(55, related.path("delimiterTag").asInt());
        assertTrue(scopeTags(dictionary, related.path("members")).contains(107));
        assertFalse(scopeTags(dictionary, definition(dictionary, "K").path("members")).contains(107));
        assertFalse(snapshot().has("dictionary"), "Dictionary metadata must be loaded separately from SSE snapshots");
    }

    @Test void quoteBuilderPreservesDescriptionsDecimalsOptionalFieldsAndCorrelation() throws Exception {
        try (FixPeer peer = connect()) {
            ObjectNode payload = message("R");
            field(payload, 131, "BUILDER-MULTI");
            ObjectNode euro = entry(payload, 146);
            field(euro, 55, "EUR/USD");
            field(euro, 107, "Euro / US dollar");
            field(euro, 537, "0");
            field(euro, 54, "1");
            field(euro, 38, "250.50000000000000000001");
            field(euro, 15, "USD");
            ObjectNode pound = entry(payload, 146);
            field(pound, 55, "GBP/USD");
            field(pound, 107, "Pound sterling");
            field(pound, 54, "");
            assertEquals(200, send(payload).code);
            await(() -> peer.messages("R", "BUILDER-MULTI").size() == 1);
            Message outgoing = peer.messages("R", "BUILDER-MULTI").getFirst();
            assertEquals(2, outgoing.getInt(146));
            Group first = outgoing.getGroup(1, new Group(146, 55));
            assertEquals("Euro / US dollar", first.getString(107));
            assertEquals("250.50000000000000000001", first.getString(38));
            Group second = outgoing.getGroup(2, new Group(146, 55));
            assertFalse(second.isSetField(54));
            assertFalse(second.isSetField(38));
            await(() -> "quoted".equals(quote("BUILDER-MULTI").path("status").asText()));
            JsonNode history = quote("BUILDER-MULTI");
            assertEquals("R", history.path("msgType").asText());
            assertEquals("quote", history.path("responseTracking").asText());
            assertEquals(2, history.path("quotes").size());
            assertEquals("1.10001", history.path("quotes").get(0).path("bid").asText());
            assertEquals("250.50000000000000000001", value(history.path("groups").get(0).path("entries").get(0), 38));
            assertEquals(409, send(payload).code, "Tracked QuoteReqID reuse must not retransmit");

            ObjectNode generated = rfq(null, "EUR/USD");
            Reply accepted = send(generated);
            assertEquals(200, accepted.code);
            String generatedId = accepted.body.path("requests").get(0).path("quoteReqId").asText();
            assertTrue(generatedId.startsWith("QR-"));
            await(() -> "quoted".equals(quote(generatedId).path("status").asText()));
            assertEquals(200, send(rfq("BUILDER-UNKNOWN", "EUR/USD", "UNKNOWN")).code);
            await(() -> "rejected".equals(quote("BUILDER-UNKNOWN").path("status").asText()));
            assertEquals("Unknown symbol", quote("BUILDER-UNKNOWN").path("text").asText());
            assertTrue(quote("BUILDER-UNKNOWN").path("quotes").isEmpty());
        }
    }

    @Test void listCancelAutofillsUtcAndReceivesListStatusWithoutGeneratingRejects() throws Exception {
        try (FixPeer peer = connect()) {
            ObjectNode payload = list("BUILDER-LIST");
            field(payload, 58, "");
            assertEquals(200, send(payload).code);
            await(() -> applications(peer, "K").size() == 1);
            Message outgoing = applications(peer, "K").getFirst();
            assertTrue(outgoing.getString(60).matches("\\d{8}-\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{3,9})?"));
            assertTrue(Duration.between(outgoing.getUtcTimeStamp(60).toInstant(ZoneOffset.UTC), Instant.now()).abs().compareTo(Duration.ofSeconds(5)) < 0);
            assertFalse(outgoing.isSetField(58));
            await(() -> snapshot().path("events").findValuesAsText("raw").stream().anyMatch(raw -> raw.contains("35=N|") && raw.contains("66=BUILDER-LIST|")));
            JsonNode history = generic("K", 66, "BUILDER-LIST");
            assertEquals("accepted", history.path("status").asText());
            assertEquals("traffic", history.path("responseTracking").asText());
            assertEquals(outgoing.getString(60), value(history, 60));
            assertEquals(200, action("test-request").code);
            await(() -> snapshot().path("status").path("probe").path("receivedAt").isTextual());
            assertTrue(peer.applications.stream().noneMatch(message -> type(message, "j")), "Valid business responses must not cause unsupported-message reject loops");
            assertTrue(loggedOn());

            ObjectNode override = list("OVERRIDE-TIME");
            field(override, 60, "20261009-07:08:09.123");
            assertEquals(200, send(override).code);
            await(() -> applications(peer, "K").size() == 2);
            assertEquals("20261009-07:08:09.123", applications(peer, "K").get(1).getString(60));
        }
    }

    @Test void malformedLogonDiagnosticsNeverExposeBinaryCredentialFragments() throws Exception {
        try (FixPeer peer = connect()) {
            String secret = "SECRET-PREFIX\u0001SECRET-TAIL";
            Message invalid = new Message();
            invalid.getHeader().setString(8, "FIX.4.4");
            invalid.getHeader().setString(35, "A");
            invalid.getHeader().setString(49, "COUNTERPARTY");
            invalid.getHeader().setString(56, "PABUMO");
            invalid.getHeader().setUtcTimeStamp(52, java.time.LocalDateTime.now(ZoneOffset.UTC));
            invalid.setInt(98, 0);
            invalid.setInt(108, 30);
            invalid.setInt(95, secret.length());
            invalid.setString(96, secret);
            assertTrue(Session.lookupSession(peer.id).getResponder().send(invalid.toString()));
            await(() -> snapshot().path("events").findValuesAsText("raw").stream()
                    .anyMatch(raw -> raw.contains("Received message without MsgSeqNum")));
            String displayed = snapshot().toString();
            assertFalse(displayed.contains("SECRET-PREFIX"), "The raw credential prefix must remain private");
            assertFalse(displayed.contains("SECRET-TAIL"), "Embedded SOH must not expose the remainder of credentials");
        }
    }

    @Test void matchingDictionaryValidSymbolsCompleteTrackedQuoteRequests() throws Exception {
        try (FixPeer peer = connect()) {
            peer.answerQuotes = false;
            for (String symbol : List.of("EUR|USD", "X".repeat(129))) {
                String id = "VALID-SYMBOL-" + symbol.length();
                assertEquals(200, send(rfq(id, symbol)).code);
                await(() -> peer.messages("R", id).size() == 1);
                peer.send(quoteMessage(id, "QUOTE-" + id, symbol, "1.10000000000000000001"));
                await(() -> !quote(id).path("status").asText().equals("sent"));
                assertEquals("quoted", quote(id).path("status").asText(), quote(id).toString());
                assertEquals(symbol, quote(id).path("quotes").get(0).path("symbol").asText());
                assertEquals("1.10000000000000000001", quote(id).path("quotes").get(0).path("bid").asText());
            }
            assertTrue(loggedOn());
        }
    }

    @Test void duplicateOlderQuoteCannotReplaceTheLatestPriceWhileOtherSymbolsAreOutstanding() throws Exception {
        try (FixPeer peer = connect()) {
            peer.answerQuotes = false;
            String id = "QUOTE-UPDATES";
            assertEquals(200, send(rfq(id, "EUR/USD", "GBP/USD")).code);
            await(() -> peer.messages("R", id).size() == 1);
            peer.send(quoteMessage(id, "OLD", "EUR/USD", "1.1"));
            peer.send(quoteMessage(id, "NEW", "EUR/USD", "1.2"));
            peer.send(quoteMessage(id, "OLD", "EUR/USD", "1.1"));
            peer.send(quoteMessage(id, "GBP", "GBP/USD", "1.15"));
            await(() -> quote(id).path("status").asText().equals("quoted"));
            JsonNode euro = null;
            for (JsonNode response : quote(id).path("quotes")) if (response.path("symbol").asText().equals("EUR/USD")) euro = response;
            assertNotNull(euro);
            assertEquals("NEW", euro.path("quoteId").asText());
            assertEquals("1.2", euro.path("bid").asText());
            assertTrue(loggedOn());
        }
    }

    @Test void quoteUpdateTrackingStopsAtItsBoundWithoutInterruptingTheSession() throws Exception {
        try (FixPeer peer = connect()) {
            peer.answerQuotes = false;
            String id = "BOUNDED-QUOTE-UPDATES";
            assertEquals(200, send(rfq(id, "EUR/USD", "GBP/USD")).code);
            await(() -> peer.messages("R", id).size() == 1);
            for (int i = 0; i <= 1000; i++) peer.send(quoteMessage(id, "UPDATE-" + i, "EUR/USD", "1.1"));
            await(() -> quote(id).path("status").asText().equals("failed"));
            assertEquals("Quote update limit reached (1000)", quote(id).path("error").asText());
            assertEquals("UPDATE-999", quote(id).path("quotes").get(0).path("quoteId").asText());
            peer.send(quoteMessage(id, "AFTER-LIMIT", "GBP/USD", "1.2"));
            assertEquals(200, action("test-request").code);
            await(() -> snapshot().path("status").path("probe").path("receivedAt").isTextual());
            assertEquals("failed", quote(id).path("status").asText());
            assertEquals(1, quote(id).path("quotes").size());
            assertTrue(loggedOn());
        }
    }

    @Test void draftRedactionKeepsTheCallerAndReturnedDraftIndependent() {
        ObjectNode input = message("BE");
        field(input, 923, "DRAFT-COPY");
        field(input, 924, "3");
        field(input, 553, "draft-user");
        field(input, 554, "draft-password");
        field(input, 925, "replacement-password");
        ObjectNode original = input.deepCopy();
        ObjectNode saved = FixDictionary.INSTANCE.draft(input);
        assertEquals(original, input, "Saving must not strip the in-memory editor's credentials");
        assertEquals("", value(saved, 554));
        assertEquals("", value(saved, 925));
        replace(saved, 553, "changed-user");
        assertEquals("draft-user", value(input, 553));
    }

    @Test void dictionaryConstructionSupportsNestedGroupsConditionalComponentsAndMultipleEnums() throws Exception {
        try (FixPeer peer = connect()) {
            ObjectNode mass = message("i");
            field(mass, 117, "MASS-BUILDER");
            ObjectNode set = entry(mass, 296);
            field(set, 302, "SET-1");
            field(set, 304, "1");
            ObjectNode quoted = entry(set, 295);
            field(quoted, 299, "ENTRY-1");
            field(quoted, 55, "EUR/USD");
            field(quoted, 107, "Nested instrument");
            field(quoted, 132, "1.10000000000000000001");
            assertEquals(200, send(mass).code);
            await(() -> applications(peer, "i").size() == 1);
            Group receivedSet = applications(peer, "i").getFirst().getGroup(1, new Group(296, 302));
            Group receivedQuote = receivedSet.getGroup(1, new Group(295, 299));
            assertEquals("Nested instrument", receivedQuote.getString(107));
            assertEquals("1.10000000000000000001", receivedQuote.getString(132));
            assertEquals(1, receivedSet.getInt(295));
            assertEquals("accepted", generic("i", 117, "MASS-BUILDER").path("status").asText());
            ObjectNode missingConditional = mass.deepCopy();
            ArrayNode fields = (ArrayNode) missingConditional.path("groups").get(0).path("entries").get(0).path("groups").get(0).path("entries").get(0).path("fields");
            for (int i = fields.size() - 1; i >= 0; i--) if (fields.get(i).path("tag").asInt() == 55) fields.remove(i);
            assertEquals(400, send(missingConditional).code, "Supplying optional Instrument fields activates required Symbol");

            ObjectNode order = message("D");
            field(order, 11, "ORDER-BUILDER");
            field(order, 55, "EUR/USD");
            field(order, 54, "1");
            field(order, 60, "20261009-07:08:09.123");
            field(order, 40, "1");
            field(order, 38, "25.00000000000000000001");
            field(order, 18, "1 A");
            ObjectNode party = entry(order, 453);
            field(party, 448, "PARTY-1");
            field(party, 447, "D");
            field(party, 452, "1");
            ObjectNode sub = entry(party, 802);
            field(sub, 523, "SUB-1");
            field(sub, 803, "1");
            assertEquals(200, send(order).code);
            await(() -> applications(peer, "D").size() == 1);
            Message received = applications(peer, "D").getFirst();
            assertEquals("1 A", received.getString(18));
            assertEquals("25.00000000000000000001", received.getString(38));
            assertEquals("SUB-1", received.getGroup(1, new Group(453, 448)).getGroup(1, new Group(802, 523)).getString(523));
            ObjectNode badEnum = order.deepCopy();
            replace(badEnum, 18, "1 !");
            assertEquals(400, send(badEnum).code);
        }
    }

    @Test void incomingEncodedListStatusKeepsEmbeddedSohInsideItsFieldAndPreservesFollowingTags() throws Exception {
        try (FixPeer peer = connect()) {
            String encoded = "Canceled\u0001107=not-a-field\u0001still text|data";
            Message response = FixPeer.listStatus("ENCODED-LIST");
            response.setInt(445, encoded.getBytes(java.nio.charset.StandardCharsets.US_ASCII).length);
            response.setString(446, encoded);
            response.setBoolean(893, true);
            peer.send(response);
            await(() -> snapshot().path("events").findValuesAsText("raw").stream().anyMatch(raw -> raw.contains("66=ENCODED-LIST|")));
            JsonNode traffic = JSON.createObjectNode();
            for (JsonNode event : snapshot().path("events")) {
                if (event.path("direction").asText().equals("in") && event.path("msgType").asText().equals("N") && value(event, 66).equals("ENCODED-LIST")) traffic = event;
            }
            assertEquals(encoded, value(traffic, 446));
            assertEquals("Y", value(traffic, 893));
            assertFalse(value(traffic, 10).isEmpty(), "Fields following encoded DATA must remain readable through CheckSum");
            assertTrue(value(traffic, 107).isEmpty(), "An embedded SOH must not manufacture a new field");
            assertEquals(200, action("test-request").code);
            await(() -> snapshot().path("status").path("probe").path("receivedAt").isTextual());
            assertTrue(peer.applications.stream().noneMatch(message -> type(message, "j")));
            assertTrue(loggedOn());
        }
    }

    @Test void validationWorksWhileStoppedWithoutChangingDraftsOrSnapshots() {
        JsonNode before = snapshot();
        ObjectNode rfq = rfq(null, "EUR/USD"), original = rfq.deepCopy();
        Reply valid = validate(rfq);
        assertEquals(200, valid.code);
        assertEquals(JSON.createObjectNode().put("valid", true), valid.body);
        assertEquals(original, rfq, "Validation must not install generated QuoteReqID in the caller's draft");
        assertTrue(validate(list("AUTOMATIC-TIME")).body.path("valid").asBoolean());
        ObjectNode missing = message("K");
        Reply invalid = validate(missing);
        assertEquals(200, invalid.code);
        assertFalse(invalid.body.path("valid").asBoolean());
        assertEquals(66, invalid.body.path("issue").path("tag").asInt());
        assertEquals(JSON.createArrayNode(), invalid.body.path("issue").path("scope"));
        assertEquals(send(missing).body.path("error"), invalid.body.path("issue").path("message"), "Send's existing error text must stay unchanged");
        assertFalse(validate(message("UNKNOWN")).body.path("valid").asBoolean());
        assertFalse(validate(message("A")).body.path("valid").asBoolean());
        assertEquals(400, call("POST", "/api/messages/validate", "not JSON").code);
        assertEquals(413, call("POST", "/api/messages/validate", " ".repeat(65_537)).code);
        assertEquals(before, snapshot(), "Validation cannot mutate status, traffic, history, config or sequences");
    }

    @Test void listStatusStandaloneReportCountValidatesWithLocationsWithoutChangingSessionState() {
        JsonNode before = snapshot();
        ObjectNode payload = listStatus("OFFLINE-LIST");
        replace(payload, 82, "0003");
        ObjectNode original = payload.deepCopy();
        assertTrue(validate(payload).body.path("valid").asBoolean());
        assertEquals(original, payload, "Preflight must preserve exact report-count and decimal strings");
        for (String count : List.of("0", "1", "2147483647")) {
            replace(payload, 82, count);
            assertTrue(validate(payload).body.path("valid").asBoolean(), count);
        }
        for (String count : List.of("", "-1", "1.5", "unfinished", "2147483648")) {
            replace(payload, 82, count);
            JsonNode issue = validate(payload).body.path("issue");
            assertEquals(82, issue.path("tag").asInt(), count);
            assertEquals(JSON.createArrayNode(), issue.path("scope"), count);
            String error = count.isEmpty() ? "message: missing required tag 82 (NoRpts)"
                : count.equals("-1") || count.equals("2147483648") ? "message: invalid NUMINGROUP format for tag 82"
                : "message: tag 82 must be an integer string";
            assertEquals(error, issue.path("message").asText(), count);
            Reply rejected = send(payload);
            assertEquals(400, rejected.code);
            assertEquals(issue.path("message"), rejected.body.path("error"));
        }
        ArrayNode rows = payload.withArray("fields");
        for (int i = 0; i < rows.size(); i++) if (rows.get(i).path("tag").asInt() == 82) { rows.remove(i); break; }
        assertEquals("message: missing required tag 82 (NoRpts)", validate(payload).body.path("issue").path("message").asText());
        ObjectNode overridden = original.deepCopy();
        field(overridden, 73, "99");
        assertEquals("message: tag 73 is not an editable field here", validate(overridden).body.path("issue").path("message").asText());
        assertThrows(FixDictionary.ValidationFailure.class, () -> FixDictionary.INSTANCE.draft(overridden));
        ObjectNode misplaced = original.deepCopy();
        field((ObjectNode) misplaced.path("groups").get(0).path("entries").get(0), 82, "1");
        JsonNode issue = validate(misplaced).body.path("issue");
        assertEquals(82, issue.path("tag").asInt());
        assertEquals(JSON.createObjectNode().put("groupTag", 73).put("entryIndex", 0), issue.path("scope").get(0));
        assertEquals(before, snapshot(), "Validation and rejected Send cannot change status, events, history or sequences");
    }

    @Test void listStatusSendsExactStandaloneReportCountWithEngineDerivedOrderCount() throws Exception {
        try (FixPeer peer = connect()) {
            ObjectNode payload = listStatus("OUTGOING-LIST");
            replace(payload, 82, "0003");
            replace(payload, 68, "2");
            ObjectNode first = (ObjectNode) payload.path("groups").get(0).path("entries").get(0);
            ObjectNode second = first.deepCopy();
            replace(second, 11, "ORDER-2");
            ((ArrayNode) payload.path("groups").get(0).path("entries")).add(second);
            ObjectNode original = payload.deepCopy();
            JsonNode before = snapshot();
            int sequence = before.path("status").path("senderSequence").asInt();
            int applications = peer.applications.size();
            assertTrue(validate(payload).body.path("valid").asBoolean());
            ObjectNode invalid = payload.deepCopy();
            replace(invalid, 82, "-1");
            assertFalse(validate(invalid).body.path("valid").asBoolean());
            assertEquals(400, send(invalid).code);
            field(invalid, 73, "2");
            replace(invalid, 82, "3");
            assertEquals(400, send(invalid).code);
            assertEquals(sequence, snapshot().path("status").path("senderSequence").asInt());
            assertEquals(applications, peer.applications.size());
            assertEquals(before, snapshot());
            Reply accepted = send(payload);
            assertEquals(200, accepted.code, accepted.body.toString());
            await(() -> applications(peer, "N").size() == 1);
            Message outgoing = applications(peer, "N").getFirst();
            assertEquals("0003", outgoing.getString(82));
            assertEquals(2, outgoing.getInt(73));
            assertEquals("ORDER-2", outgoing.getGroup(2, new Group(73, 11)).getString(11));
            String wire = peer.inboundWire.stream().filter(raw -> raw.contains("66=OUTGOING-LIST\u0001")).findFirst().orElseThrow();
            assertTrue(wire.contains("66=OUTGOING-LIST\u000168=2\u000182=0003\u000183=1\u0001429=2\u0001431=6\u000173=2\u0001"), wire);
            assertTrue(wire.contains("11=ORDER-1\u000114=0\u000139=4\u0001151=0\u000184=250.50000000000000000001\u00016=0\u0001"), wire);
            assertEquals(sequence, outgoing.getHeader().getInt(34));
            assertEquals(sequence + 1, snapshot().path("status").path("senderSequence").asInt());
            assertEquals(original, payload);
            assertEquals("accepted", generic("N", 66, "OUTGOING-LIST").path("status").asText());
            assertTrue(loggedOn());
        }
    }

    @Test void listStatusUnfinishedCountsAndTemplatesSurviveSaveTransferAndRestart() throws Exception {
        JsonNode before = snapshot();
        String collection = call("POST", "/api/collections", "{\"name\":\"List status drafts\"}").body.path("collection").path("id").asText();
        for (String count : List.of("", "unfinished", "0003", "{{reports}}")) {
            ObjectNode payload = listStatus("SAVED-LIST");
            replace(payload, 82, count);
            if (count.equals("{{reports}}")) {
                for (JsonNode row : payload.path("fields")) if (row.path("tag").asInt() == 82) ((ObjectNode) row).put("template", true);
            }
            ObjectNode body = JSON.createObjectNode().put("collectionId", collection).put("name", "Report count " + count);
            body.set("message", payload);
            Reply saved = call("POST", "/api/saved-requests", body.toString());
            assertEquals(200, saved.code, saved.body.toString());
            String id = saved.body.path("savedRequest").path("id").asText();
            assertEquals(payload, call("GET", "/api/saved-requests/" + id, null).body.path("message"));
        }
        JsonNode selected = call("GET", "/api/collections/" + collection + "/export", null).body;
        assertEquals(2, selected.path("version").asInt());
        assertEquals(4, selected.path("collections").get(0).path("requests").size());
        assertEquals(200, call("POST", "/api/collections/import", selected.toString()).code);
        JsonNode exported = call("GET", "/api/collections/export", null).body;
        assertEquals(2, exported.path("collections").size());
        assertEquals(exported.path("collections").get(0), exported.path("collections").get(1));
        assertEquals(before, snapshot());
        service.close();
        service = new FixEngineService(temporary.resolve("service"));
        service.startHttp(0);
        assertEquals(exported, call("GET", "/api/collections/export", null).body);
        assertEquals(selected, call("GET", "/api/collections/" + collection + "/export", null).body);
    }

    @Test void validationLocatesFieldsAndMissingValuesInNestedZeroBasedGroupScopes() {
        ObjectNode rfq = rfq("LOCATIONS", "EUR/USD", "GBP/USD");
        ObjectNode second = (ObjectNode) rfq.path("groups").get(0).path("entries").get(1);
        field(second, 38, "NaN");
        JsonNode issue = validate(rfq).body.path("issue");
        assertEquals(38, issue.path("tag").asInt());
        assertEquals(JSON.createObjectNode().put("groupTag", 146).put("entryIndex", 1), issue.path("scope").get(0));
        assertEquals(1, issue.path("scope").size());
        replace(second, 38, "1.00000000000000000001");
        ObjectNode party = entry(second, 453);
        field(party, 448, "PARTY"); field(party, 447, "D"); field(party, 452, "1");
        ObjectNode sub = entry(party, 802);
        field(sub, 523, "SUB-1"); field(sub, 803, "1");
        ObjectNode badSub = entry(party, 802);
        field(badSub, 523, "SUB-2"); field(badSub, 803, "2.");
        issue = validate(rfq).body.path("issue");
        assertEquals(803, issue.path("tag").asInt());
        ArrayNode expectedScope = JSON.createArrayNode();
        expectedScope.addObject().put("groupTag", 146).put("entryIndex", 1);
        expectedScope.addObject().put("groupTag", 453).put("entryIndex", 0);
        expectedScope.addObject().put("groupTag", 802).put("entryIndex", 1);
        assertEquals(expectedScope, issue.path("scope"));
        replace(badSub, 803, "1");
        assertTrue(validate(rfq).body.path("valid").asBoolean());
        replace(second, 55, "");
        issue = validate(rfq).body.path("issue");
        assertEquals(55, issue.path("tag").asInt());
        assertEquals(1, issue.path("scope").size());
        assertEquals(1, issue.path("scope").get(0).path("entryIndex").asInt());
        replace(second, 55, "GBP/USD");
        field(badSub, 523, "DUPLICATE");
        issue = validate(rfq).body.path("issue");
        assertEquals(523, issue.path("tag").asInt());
        assertEquals(expectedScope, issue.path("scope"));
    }

    @Test void nestedIntegerOverflowRetainsLocationsExactValuesAndUnfinishedSavedDrafts() throws Exception {
        JsonNode before = snapshot();
        ObjectNode payload = nestedIntegerRfq("2147483648");
        ObjectNode sub = (ObjectNode) payload.path("groups").get(0).path("entries").get(1)
            .path("groups").get(0).path("entries").get(0).path("groups").get(0).path("entries").get(1);
        ArrayNode scope = JSON.createArrayNode();
        scope.addObject().put("groupTag", 146).put("entryIndex", 1);
        scope.addObject().put("groupTag", 453).put("entryIndex", 0);
        scope.addObject().put("groupTag", 802).put("entryIndex", 1);
        for (String value : List.of("2147483648", "-2147483649")) {
            replace(sub, 803, value);
            ObjectNode original = payload.deepCopy();
            JsonNode issue = validate(payload).body.path("issue");
            assertEquals("Invalid format for tag 803 (PartySubIDType)", issue.path("message").asText());
            assertEquals(803, issue.path("tag").asInt());
            assertEquals(scope, issue.path("scope"));
            Reply rejected = send(payload);
            assertEquals(400, rejected.code);
            assertEquals(issue.path("message"), rejected.body.path("error"));
            assertEquals(original, payload);
        }
        replace(sub, 803, "2.");
        JsonNode malformed = validate(payload).body.path("issue");
        assertEquals("message/146[2]/453[1]/802[2]: tag 803 must be an integer string", malformed.path("message").asText());
        assertEquals(scope, malformed.path("scope"));
        for (String value : List.of("-2147483648", "2147483647", "0", "-0", "0000", "0002147483647", "-0002147483648", "")) {
            replace(sub, 803, value);
            ObjectNode original = payload.deepCopy();
            assertTrue(validate(payload).body.path("valid").asBoolean(), value);
            ObjectNode normalized = FixDictionary.INSTANCE.prepare(payload).body();
            JsonNode normalizedSub = normalized.path("groups").get(0).path("entries").get(1)
                .path("groups").get(0).path("entries").get(0).path("groups").get(0).path("entries").get(1);
            assertEquals(value, value(normalizedSub, 803));
            assertEquals(value.isEmpty() ? 1 : 2, normalizedSub.path("fields").size(), "Blank optional INT values remain omitted");
            assertEquals(original, payload);
        }
        String collection = call("POST", "/api/collections", "{\"name\":\"Integer drafts\"}").body.path("collection").path("id").asText();
        for (String value : List.of("", "unfinished", "2147483648", "-2147483649", "0000", "{{type}}")) {
            ObjectNode unfinished = nestedIntegerRfq(value);
            if (value.equals("{{type}}")) {
                for (JsonNode row : unfinished.path("groups").get(0).path("entries").get(1)
                        .path("groups").get(0).path("entries").get(0).path("groups").get(0).path("entries").get(1).path("fields")) {
                    if (row.path("tag").asInt() == 803) ((ObjectNode) row).put("template", true);
                }
            }
            ObjectNode body = JSON.createObjectNode().put("collectionId", collection).put("name", "Integer " + value);
            body.set("message", unfinished);
            Reply saved = call("POST", "/api/saved-requests", body.toString());
            assertEquals(200, saved.code, saved.body.toString());
            assertEquals(unfinished, saved.body.path("savedRequest").path("message"));
        }
        JsonNode selected = call("GET", "/api/collections/" + collection + "/export", null).body;
        assertEquals(6, selected.path("collections").get(0).path("requests").size());
        assertEquals(200, call("POST", "/api/collections/import", selected.toString()).code);
        JsonNode exported = call("GET", "/api/collections/export", null).body;
        assertEquals(2, exported.path("collections").size());
        assertEquals(exported.path("collections").get(0), exported.path("collections").get(1));
        assertEquals(before, snapshot(), "Preflight, rejected Send and draft persistence cannot mutate the session");
        service.close();
        service = new FixEngineService(temporary.resolve("service"));
        service.startHttp(0);
        assertEquals(exported, call("GET", "/api/collections/export", null).body);
        assertEquals(selected, call("GET", "/api/collections/" + collection + "/export", null).body);
    }

    @Test void nestedIntegerOverflowWhileLoggedOnNeverConsumesSequencesOrChangesHistory() throws Exception {
        try (FixPeer peer = connect()) {
            JsonNode before = snapshot();
            ObjectNode payload = nestedIntegerRfq("2147483648");
            ObjectNode sub = (ObjectNode) payload.path("groups").get(0).path("entries").get(1)
                .path("groups").get(0).path("entries").get(0).path("groups").get(0).path("entries").get(1);
            for (String value : List.of("2147483648", "-2147483649")) {
                replace(sub, 803, value);
                JsonNode issue = validate(payload).body.path("issue");
                assertEquals(3, issue.path("scope").size());
                assertEquals(400, send(payload).code);
            }
            assertTrue(peer.applications.isEmpty());
            assertEquals(before, snapshot(), "Invalid preflight and Send cannot transmit, consume sequences or alter history");
            replace(sub, 803, "0000");
            int sequence = before.path("status").path("senderSequence").asInt();
            Reply accepted = send(payload);
            assertEquals(200, accepted.code, accepted.body.toString());
            await(() -> peer.messages("R", "INTEGER-LOCATION").size() == 1);
            Message outgoing = peer.messages("R", "INTEGER-LOCATION").getFirst();
            Group received = outgoing.getGroup(2, new Group(146, 55)).getGroup(1, new Group(453, 448)).getGroup(2, new Group(802, 523));
            assertEquals("0000", received.getString(803));
            assertTrue(peer.inboundWire.stream().anyMatch(raw -> raw.contains("523=SUB-2\u0001803=0000\u0001")));
            assertEquals(sequence, outgoing.getHeader().getInt(34));
            assertEquals(sequence + 1, snapshot().path("status").path("senderSequence").asInt());
            assertTrue(loggedOn());
        }
    }

    @Test void validationLocatesNonEnumCharWithoutChangingErrorTextOrUnfinishedDrafts() {
        JsonNode before = snapshot();
        ObjectNode rfq = rfq("CHAR-LOCATION", "EUR/USD", "GBP/USD");
        ObjectNode second = (ObjectNode) rfq.path("groups").get(0).path("entries").get(1);
        field(second, 206, "XX");
        ObjectNode original = rfq.deepCopy();
        JsonNode issue = validate(rfq).body.path("issue");
        assertEquals("Invalid format for tag 206 (OptAttribute)", issue.path("message").asText());
        assertEquals(206, issue.path("tag").asInt());
        assertEquals(JSON.createArrayNode().addObject().put("groupTag", 146).put("entryIndex", 1), issue.path("scope").get(0));
        assertEquals(1, issue.path("scope").size());
        Reply rejected = send(rfq);
        assertEquals(400, rejected.code);
        assertEquals(issue.path("message"), rejected.body.path("error"));
        assertEquals(original, rfq);

        ObjectNode templated = rfq.deepCopy();
        ((ObjectNode) templated.path("groups").get(0).path("entries").get(1).path("fields").get(1)).put("value", "{{attribute}}").put("template", true);
        String collection = call("POST", "/api/collections", "{\"name\":\"CHAR drafts\"}").body.path("collection").path("id").asText();
        for (ObjectNode unfinished : List.of(rfq, templated)) {
            ObjectNode body = JSON.createObjectNode().put("name", "Unfinished").put("collectionId", collection);
            body.set("message", unfinished);
            Reply saved = call("POST", "/api/saved-requests", body.toString());
            assertEquals(200, saved.code, saved.body.toString());
            String id = saved.body.path("savedRequest").path("id").asText();
            assertEquals(unfinished, call("GET", "/api/saved-requests/" + id, null).body.path("message"));
        }
        for (String value : List.of("X", "")) {
            replace(second, 206, value);
            assertTrue(validate(rfq).body.path("valid").asBoolean(), value);
        }
        assertEquals(before, snapshot(), "Validation and rejected Send cannot change session, traffic, history or sequences");
    }

    @Test void validationLocatesBooleanWithoutChangingErrorTextOrUnfinishedDrafts() {
        JsonNode before = snapshot();
        ObjectNode orderList = message("E");
        field(orderList, 66, "BOOLEAN-LOCATION"); field(orderList, 394, "1"); field(orderList, 68, "1");
        ObjectNode order = entry(orderList, 73);
        field(order, 11, "ORDER-1"); field(order, 67, "1"); field(order, 55, "EUR/USD");
        field(order, 54, "1"); field(order, 38, "1"); field(order, 114, "maybe");
        ObjectNode original = orderList.deepCopy();
        JsonNode issue = validate(orderList).body.path("issue");
        assertEquals("Invalid format for tag 114 (LocateReqd)", issue.path("message").asText());
        assertEquals(114, issue.path("tag").asInt());
        assertEquals(JSON.createArrayNode().addObject().put("groupTag", 73).put("entryIndex", 0), issue.path("scope").get(0));
        assertEquals(1, issue.path("scope").size());
        Reply rejected = send(orderList);
        assertEquals(400, rejected.code);
        assertEquals(issue.path("message"), rejected.body.path("error"));
        assertEquals(original, orderList);

        ObjectNode templated = orderList.deepCopy();
        ((ObjectNode) templated.path("groups").get(0).path("entries").get(0).path("fields").get(5)).put("value", "{{locate}}").put("template", true);
        String collection = call("POST", "/api/collections", "{\"name\":\"BOOLEAN drafts\"}").body.path("collection").path("id").asText();
        for (ObjectNode unfinished : List.of(orderList, templated)) {
            ObjectNode body = JSON.createObjectNode().put("name", "Unfinished").put("collectionId", collection);
            body.set("message", unfinished);
            Reply saved = call("POST", "/api/saved-requests", body.toString());
            assertEquals(200, saved.code, saved.body.toString());
            String id = saved.body.path("savedRequest").path("id").asText();
            assertEquals(unfinished, call("GET", "/api/saved-requests/" + id, null).body.path("message"));
        }
        for (String value : List.of("Y", "N", "")) {
            replace(order, 114, value);
            assertTrue(validate(orderList).body.path("valid").asBoolean(), value);
        }
        ObjectNode reject = message("9");
        field(reject, 37, "ORDER-1"); field(reject, 11, "CANCEL-1"); field(reject, 41, "ORDER-1");
        field(reject, 39, "0"); field(reject, 434, "1"); field(reject, 636, "maybe");
        issue = validate(reject).body.path("issue");
        assertEquals("Invalid format for tag 636 (WorkingIndicator)", issue.path("message").asText());
        assertEquals(636, issue.path("tag").asInt());
        assertEquals(JSON.createArrayNode(), issue.path("scope"));
        for (String value : List.of("Y", "N", "")) {
            replace(reject, 636, value);
            assertTrue(validate(reject).body.path("valid").asBoolean(), value);
        }
        assertEquals(before, snapshot(), "Validation and rejected Send cannot change session, traffic, history or sequences");
    }

    @Test void validationWhileLoggedOnDoesNotTransmitOrRevealCredentialValues() throws Exception {
        try (FixPeer peer = connect()) {
            JsonNode before = snapshot();
            int applications = peer.applications.size();
            ObjectNode user = message("BE");
            field(user, 923, "VALIDATION-USER"); field(user, 924, "3"); field(user, 553, "tester");
            field(user, 554, "validation-password-secret"); field(user, 925, "validation-new-secret");
            Reply result = validate(user);
            assertEquals(200, result.code);
            assertTrue(result.body.path("valid").asBoolean());
            assertFalse(result.body.toString().contains("secret"));
            replace(user, 554, "validation-private\nsecret");
            result = validate(user);
            assertFalse(result.body.path("valid").asBoolean());
            assertEquals(554, result.body.path("issue").path("tag").asInt());
            assertFalse(result.body.toString().contains("validation-private"));
            assertEquals(applications, peer.applications.size());
            assertEquals(before, snapshot());
        }
    }

    @Test void invalidInputsNeverTransmitOrConsumeSequenceNumbers() throws Exception {
        assertEquals(409, send(list("DISCONNECTED")).code);
        try (FixPeer peer = connect()) {
            int sequence = snapshot().path("status").path("senderSequence").asInt();
            int applications = peer.applications.size();
            List<ObjectNode> invalid = new java.util.ArrayList<>();
            invalid.add(message("A"));
            invalid.add(message("UNKNOWN"));
            invalid.add(message("K"));
            invalid.add(message("R"));
            for (int tag : new int[]{8, 9, 10, 34, 35, 49, 52, 56, 146, 99999, 107, 354, 355}) {
                ObjectNode input = list("INVALID");
                field(input, tag, "1");
                invalid.add(input);
            }
            ObjectNode duplicate = list("INVALID");
            field(duplicate, 66, "DUPLICATE");
            invalid.add(duplicate);
            ObjectNode misplaced = rfq("INVALID", "EUR/USD");
            field(misplaced, 107, "Instrument description belongs inside NoRelatedSym");
            invalid.add(misplaced);
            ObjectNode manualCount = rfq("INVALID", "EUR/USD");
            field(manualCount, 146, "1");
            invalid.add(manualCount);
            ObjectNode repeatedWithinGroup = rfq("INVALID", "EUR/USD");
            field((ObjectNode) repeatedWithinGroup.path("groups").get(0).path("entries").get(0), 55, "GBP/USD");
            invalid.add(repeatedWithinGroup);
            ObjectNode numeric = list("INVALID");
            numeric.withArray("fields").addObject().put("tag", 58).put("value", 123);
            invalid.add(numeric);
            ObjectNode incorrectDate = list("INVALID");
            field(incorrectDate, 60, "20260230-00:00:00");
            invalid.add(incorrectDate);
            ObjectNode incorrectLocalDate = list("INVALID");
            field(incorrectLocalDate, 75, "20260230");
            invalid.add(incorrectLocalDate);
            for (var badFormat : java.util.Map.of(200, "202613", 470, "USA", 15, "US").entrySet()) {
                ObjectNode input = rfq("INVALID", "EUR/USD");
                field((ObjectNode) input.path("groups").get(0).path("entries").get(0), badFormat.getKey(), badFormat.getValue());
                invalid.add(input);
            }
            for (String value : List.of("line\nbreak", "Euro €", "SOH\u0001value")) {
                ObjectNode input = list("INVALID");
                field(input, 58, value);
                invalid.add(input);
            }
            ObjectNode badSide = rfq("INVALID", "EUR/USD");
            field((ObjectNode) badSide.path("groups").get(0).path("entries").get(0), 54, "!");
            invalid.add(badSide);
            for (String decimal : List.of("NaN", "Infinity", "1e2", "12.3.4")) {
                ObjectNode input = rfq("INVALID", "EUR/USD");
                field((ObjectNode) input.path("groups").get(0).path("entries").get(0), 38, decimal);
                invalid.add(input);
            }
            ObjectNode missingDelimiter = rfq("INVALID", "EUR/USD");
            ((ObjectNode) missingDelimiter.path("groups").get(0).path("entries").get(0)).putArray("fields").addObject().put("tag", 107).put("value", "Missing symbol");
            invalid.add(missingDelimiter);
            ObjectNode duplicateGroup = rfq("INVALID", "EUR/USD");
            duplicateGroup.withArray("groups").add(duplicateGroup.path("groups").get(0).deepCopy());
            invalid.add(duplicateGroup);
            ObjectNode wrongShape = list("INVALID");
            wrongShape.put("fields", "invalid");
            invalid.add(wrongShape);
            ObjectNode wrongGroup = list("INVALID");
            entry(wrongGroup, 146);
            invalid.add(wrongGroup);
            for (ObjectNode input : invalid) assertEquals(400, send(input).code, input.toString());
            assertEquals(applications, peer.applications.size());
            assertEquals(sequence, snapshot().path("status").path("senderSequence").asInt(), "Validation cannot consume FIX sequences");
            assertTrue(snapshot().path("requests").isEmpty());
            assertTrue(loggedOn());
        }
    }

    @Test void nonIndicativeOrDuplicateSymbolsUseTrafficHistoryAndCredentialFieldsAreRedacted() throws Exception {
        try (FixPeer peer = connect()) {
            peer.answerQuotes = false;
            ObjectNode duplicate = rfq("RFQ-TRAFFIC", "EUR/USD", "EUR/USD");
            assertEquals(200, send(duplicate).code);
            assertEquals("traffic", quote("RFQ-TRAFFIC").path("responseTracking").asText());
            assertEquals("accepted", quote("RFQ-TRAFFIC").path("status").asText());
            ObjectNode nonIndicative = rfq("RFQ-FIRM", "EUR/USD");
            field((ObjectNode) nonIndicative.path("groups").get(0).path("entries").get(0), 537, "1");
            assertEquals(200, send(nonIndicative).code);
            assertEquals("traffic", quote("RFQ-FIRM").path("responseTracking").asText());
            assertEquals("accepted", quote("RFQ-FIRM").path("status").asText());

            ObjectNode user = message("BE");
            field(user, 923, "USER-BUILDER");
            field(user, 924, "3");
            field(user, 553, "test-user");
            field(user, 554, "builder-old|password-secret");
            field(user, 925, "builder-new|password-secret");
            Reply result = send(user);
            assertEquals(200, result.code);
            await(() -> applications(peer, "BE").size() == 1);
            Message received = applications(peer, "BE").getFirst();
            assertEquals("builder-old|password-secret", received.getString(554));
            assertEquals("builder-new|password-secret", received.getString(925));
            assertEquals("[REDACTED]", value(generic("BE", 923, "USER-BUILDER"), 554));
            assertEquals("[REDACTED]", value(generic("BE", 923, "USER-BUILDER"), 925));
            assertFalse(result.body.toString().contains("builder-old|password-secret"));
            assertFalse(snapshot().toString().contains("builder-new|password-secret"));
            ObjectNode malformed = user.deepCopy();
            replace(malformed, 924, "invalid");
            assertEquals(400, send(malformed).code);
            assertFalse(send(malformed).body.toString().contains("builder-old|password-secret"));
            action("stop");
            try (var files = Files.walk(temporary.resolve("service"))) {
                for (Path file : files.filter(Files::isRegularFile).toList()) {
                    String content = new String(Files.readAllBytes(file), java.nio.charset.StandardCharsets.ISO_8859_1);
                    assertFalse(content.contains("builder-old|password-secret"), file.toString());
                    assertFalse(content.contains("builder-new|password-secret"), file.toString());
                }
            }
        }
    }

    @Test void genericHistoryEvictsAcceptedEntriesWhilePreservingOutstandingQuotes() throws Exception {
        try (FixPeer peer = connect()) {
            peer.answerQuotes = false;
            peer.answerLists = false;
            assertEquals(200, send(rfq("KEEP-OUTSTANDING", "EUR/USD")).code);
            for (int i = 0; i < 220; i++) assertEquals(200, send(list("GENERIC-" + i)).code);
            await(() -> applications(peer, "K").size() == 220);
            assertEquals(200, snapshot().path("requests").size());
            assertEquals("sent", quote("KEEP-OUTSTANDING").path("status").asText());
            assertTrue(generic("K", 66, "GENERIC-0").isEmpty());
            assertEquals("accepted", generic("K", 66, "GENERIC-219").path("status").asText());
            action("logout");
            await(() -> !loggedOn());
            assertEquals("closed", quote("KEEP-OUTSTANDING").path("status").asText());
            assertEquals("accepted", generic("K", 66, "GENERIC-219").path("status").asText());
        }
    }

    @Test void genericMessagesSurviveServiceRestartAndReplayWithOriginalSequence() throws Exception {
        try (FixPeer peer = connect()) {
            assertEquals(200, send(list("GENERIC-REPLAY")).code);
            await(() -> applications(peer, "K").size() == 1);
            Message original = applications(peer, "K").getFirst();
            int sequence = original.getHeader().getInt(34);
            String time = original.getHeader().getString(52);
            int logons = peer.logons.get();
            service.close();
            service = new FixEngineService(temporary.resolve("service"));
            service.startHttp(0);
            assertEquals(200, action("start").code);
            await(() -> loggedOn() && peer.logons.get() > logons);
            Message resend = new Message();
            resend.getHeader().setString(35, "2");
            resend.setInt(7, sequence);
            resend.setInt(16, sequence);
            peer.send(resend);
            await(() -> peer.inboundWire.stream().anyMatch(raw -> raw.contains("66=GENERIC-REPLAY\u0001") && raw.contains("43=Y\u0001")));
            String replay = peer.inboundWire.stream().filter(raw -> raw.contains("66=GENERIC-REPLAY\u0001") && raw.contains("43=Y\u0001")).findFirst().orElseThrow();
            assertTrue(replay.contains("34=" + sequence + "\u0001"));
            assertTrue(replay.contains("122=" + time + "\u0001"));
            assertTrue(replay.contains("60=" + original.getString(60) + "\u0001"));
            assertTrue(loggedOn());
        }
    }

    private FixPeer connect() throws Exception {
        int port = freePort();
        assertEquals(200, call("PUT", "/api/config", JSON.createObjectNode().put("port", port).put("heartbeatInterval", 30).toString()).code);
        FixPeer peer = new FixPeer(port);
        peer.start();
        assertEquals(200, action("start").code);
        await(() -> loggedOn() && peer.loggedOn());
        return peer;
    }

    private static ObjectNode message(String type) {
        ObjectNode result = JSON.createObjectNode().put("msgType", type);
        result.putArray("fields");
        result.putArray("groups");
        return result;
    }
    private Reply validate(ObjectNode body) { return call("POST", "/api/messages/validate", body.toString()); }
    private static ObjectNode list(String id) { ObjectNode result = message("K"); field(result, 66, id); return result; }
    private static ObjectNode listStatus(String id) {
        ObjectNode result = message("N");
        field(result, 66, id); field(result, 429, "2"); field(result, 82, "1");
        field(result, 431, "6"); field(result, 83, "1"); field(result, 68, "1");
        ObjectNode order = entry(result, 73);
        field(order, 11, "ORDER-1"); field(order, 14, "0"); field(order, 39, "4");
        field(order, 151, "0"); field(order, 84, "250.50000000000000000001"); field(order, 6, "0");
        return result;
    }
    private static Message quoteMessage(String requestId, String quoteId, String symbol, String bid) {
        Message result = new Message();
        result.getHeader().setString(35, "S");
        result.setString(131, requestId);
        result.setString(117, quoteId);
        result.setString(55, symbol);
        result.setString(132, bid);
        result.setString(133, "1.3");
        return result;
    }
    private static ObjectNode rfq(String id, String... symbols) {
        ObjectNode result = message("R");
        if (id != null) field(result, 131, id);
        for (String symbol : symbols) field(entry(result, 146), 55, symbol);
        return result;
    }
    private static ObjectNode nestedIntegerRfq(String value) {
        ObjectNode result = rfq("INTEGER-LOCATION", "EUR/USD", "GBP/USD");
        ObjectNode second = (ObjectNode) result.path("groups").get(0).path("entries").get(1);
        ObjectNode party = entry(second, 453);
        field(party, 448, "PARTY"); field(party, 447, "D"); field(party, 452, "1");
        ObjectNode first = entry(party, 802);
        field(first, 523, "SUB-1"); field(first, 803, "1");
        ObjectNode sub = entry(party, 802);
        field(sub, 523, "SUB-2"); field(sub, 803, value);
        return result;
    }
    private static void field(ObjectNode node, int tag, String value) { node.withArray("fields").addObject().put("tag", tag).put("value", value); }
    private static void replace(ObjectNode node, int tag, String value) {
        for (JsonNode field : node.path("fields")) if (field.path("tag").asInt() == tag) { ((ObjectNode) field).put("value", value); return; }
        throw new AssertionError("No field " + tag);
    }
    private static ObjectNode entry(ObjectNode node, int tag) {
        ArrayNode groups = node.withArray("groups");
        ObjectNode group = null;
        for (JsonNode existing : groups) if (existing.path("tag").asInt() == tag) group = (ObjectNode) existing;
        if (group == null) { group = groups.addObject().put("tag", tag); group.putArray("entries"); }
        ObjectNode result = group.withArray("entries").addObject();
        result.putArray("fields");
        result.putArray("groups");
        return result;
    }
    private static JsonNode definition(JsonNode dictionary, String type) {
        for (JsonNode message : dictionary.path("messages")) if (type.equals(message.path("msgType").asText())) return message;
        throw new AssertionError("Missing dictionary message " + type);
    }
    private static JsonNode member(JsonNode members, String kind, int tag) {
        for (JsonNode member : members) if (kind.equals(member.path("kind").asText()) && member.path("tag").asInt() == tag) return member;
        throw new AssertionError("Missing " + kind + " " + tag);
    }
    private static Set<Integer> scopeTags(JsonNode dictionary, JsonNode members) {
        Set<Integer> tags = new HashSet<>();
        for (JsonNode member : members) {
            if ("component".equals(member.path("kind").asText())) tags.addAll(scopeTags(dictionary, dictionary.path("components").path(member.path("name").asText())));
            else tags.add(member.path("tag").asInt());
        }
        return tags;
    }
    private static String value(JsonNode node, int tag) {
        for (JsonNode field : node.path("fields")) if (field.path("tag").asInt() == tag) return field.path("value").asText();
        return "";
    }
    private static boolean type(Message message, String type) {
        try { return type.equals(message.getHeader().getString(35)); }
        catch (Exception ignored) { return false; }
    }
    private static List<Message> applications(FixPeer peer, String type) { return peer.applications.stream().filter(message -> type(message, type)).toList(); }
    private JsonNode quote(String id) {
        for (JsonNode request : snapshot().path("requests")) if (id.equals(request.path("quoteReqId").asText())) return request;
        return JSON.createObjectNode();
    }
    private JsonNode generic(String type, int tag, String value) {
        for (JsonNode request : snapshot().path("requests")) if (type.equals(request.path("msgType").asText()) && value.equals(value(request, tag))) return request;
        return JSON.createObjectNode();
    }
    private boolean loggedOn() { return snapshot().path("status").path("loggedOn").asBoolean(); }
    private JsonNode snapshot() { return call("GET", "/api/session", null).body; }
    private Reply action(String name) { return call("POST", "/api/session/" + name, "{}"); }
    private Reply send(ObjectNode body) { return call("POST", "/api/messages", body.toString()); }
    private Reply call(String method, String route, String body) {
        try {
            HttpRequest.Builder request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + service.httpPort() + route)).timeout(Duration.ofSeconds(8));
            if (body != null) request.header("Content-Type", "application/json");
            request.method(method, body == null ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofString(body));
            HttpResponse<String> result = client.send(request.build(), HttpResponse.BodyHandlers.ofString());
            return new Reply(result.statusCode(), JSON.readTree(result.body()));
        } catch (Exception e) { throw new IllegalStateException(method + " " + route, e); }
    }
    private record Reply(int code, JsonNode body) {}
}
