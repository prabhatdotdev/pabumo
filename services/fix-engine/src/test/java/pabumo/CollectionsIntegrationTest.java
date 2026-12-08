package pabumo;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.io.TempDir;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermission;
import java.sql.Connection;
import java.sql.DriverManager;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Set;

import static pabumo.FixEngineIntegrationTest.await;
import static pabumo.FixEngineIntegrationTest.freePort;
import static org.junit.jupiter.api.Assertions.*;

@Timeout(30)
class CollectionsIntegrationTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    @TempDir Path temporary;
    private FixEngineService service;
    private final HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3)).build();

    @BeforeEach void open() throws Exception { restart(); }
    @AfterEach void close() { if (service != null) service.close(); }

    @Test void crudRevisionsMovesDuplicatesAndCascadeAreAtomicAndDoNotChangeTheSessionSnapshot() throws Exception {
        JsonNode snapshot = snapshot();
        assertTrue(library().path("collections").isEmpty());
        String first = collection(" First ");
        String second = collection("Second");
        String duplicateCollection = collection("First");
        assertNotEquals(first, duplicateCollection);
        mutate("DELETE", "/api/collections/" + duplicateCollection, JSON.createObjectNode().put("expectedRevision", 1));
        assertEquals("First", container(library(), first).path("name").asText());
        JsonNode renamedCollection = mutate("PUT", "/api/collections/" + first,
                JSON.createObjectNode().put("name", "Renamed collection").put("expectedRevision", 1)).path("library");
        assertEquals(2, revision(renamedCollection, first));
        ObjectNode create = saveBody(first, " First request ", listDraft("LIST-1"));
        JsonNode result = mutate("POST", "/api/saved-requests", create);
        JsonNode saved = result.path("savedRequest");
        String id = saved.path("id").asText();
        assertFalse(id.isEmpty());
        assertEquals("First request", saved.path("name").asText());
        assertEquals(1, saved.path("revision").asInt());
        assertEquals(first, saved.path("collectionId").asText());
        assertEquals("K", saved.path("msgType").asText());
        Instant.parse(saved.path("createdAt").asText());
        Instant.parse(saved.path("updatedAt").asText());
        assertEquals(saved, getSaved(id));
        JsonNode summary = container(result.path("library"), first).path("requests").get(0);
        assertFalse(summary.has("message"), "Library summaries must not carry message payloads");
        assertEquals(id, summary.path("id").asText());
        assertEquals(3, revision(result.path("library"), first));

        result = mutate("PUT", "/api/saved-requests/" + id,
                JSON.createObjectNode().put("name", "Renamed request").put("expectedRevision", 1));
        assertEquals(2, result.path("savedRequest").path("revision").asInt());
        assertEquals(4, revision(result.path("library"), first));
        ObjectNode replacement = JSON.createObjectNode().put("expectedRevision", 2);
        ObjectNode changedType = message("R");
        field(changedType, 131, "RFQ-2");
        replacement.set("message", changedType);
        result = mutate("PUT", "/api/saved-requests/" + id, replacement);
        assertEquals(3, result.path("savedRequest").path("revision").asInt());
        assertEquals("RFQ-2", value(result.path("savedRequest").path("message"), 131));
        assertEquals("R", result.path("savedRequest").path("msgType").asText());
        assertEquals("R", container(result.path("library"), first).path("requests").get(0).path("msgType").asText());
        assertEquals(5, revision(result.path("library"), first));
        result = mutate("PUT", "/api/saved-requests/" + id,
                JSON.createObjectNode().put("collectionId", second).put("expectedRevision", 3));
        assertEquals(4, result.path("savedRequest").path("revision").asInt());
        assertEquals(saved.path("createdAt"), result.path("savedRequest").path("createdAt"));
        assertEquals(6, revision(result.path("library"), first));
        assertEquals(2, revision(result.path("library"), second));
        assertTrue(container(result.path("library"), first).path("requests").isEmpty());
        JsonNode beforeConflict = library();
        assertEquals(400, call("PUT", "/api/saved-requests/" + id, JSON.createObjectNode().put("name", "Missing revision")).code);
        assertEquals(400, call("DELETE", "/api/saved-requests/" + id, JSON.createObjectNode().put("expectedRevision", 0)).code);
        assertEquals(409, call("PUT", "/api/saved-requests/" + id, JSON.createObjectNode().put("name", "Stale").put("expectedRevision", 3)).code);
        assertEquals(409, call("DELETE", "/api/saved-requests/" + id, JSON.createObjectNode().put("expectedRevision", 3)).code);
        assertEquals(409, call("DELETE", "/api/collections/" + first, JSON.createObjectNode().put("expectedRevision", 5)).code);
        assertEquals(beforeConflict, library());
        result = mutate("DELETE", "/api/saved-requests/" + id, JSON.createObjectNode().put("expectedRevision", 4));
        assertEquals(3, revision(result.path("library"), second));
        assertEquals(404, call("GET", "/api/saved-requests/" + id, null).code);

        JsonNode one = mutate("POST", "/api/saved-requests", saveBody(second, "Same name", listDraft("DUPLICATE"))).path("savedRequest");
        JsonNode two = mutate("POST", "/api/saved-requests", saveBody(second, "Same name", one.path("message"))).path("savedRequest");
        assertNotEquals(one.path("id").asText(), two.path("id").asText());
        assertEquals(5, revision(library(), second));
        result = mutate("DELETE", "/api/collections/" + second, JSON.createObjectNode().put("expectedRevision", 5));
        assertEquals(1, result.path("library").path("collections").size());
        assertEquals(404, call("GET", "/api/saved-requests/" + one.path("id").asText(), null).code);
        assertEquals(404, call("GET", "/api/saved-requests/" + two.path("id").asText(), null).code);
        assertEquals(snapshot, snapshot());
        assertFalse(snapshot().has("collections"));
    }

    @Test void incompleteNestedDraftsRoundTripWithoutSendDefaultsOrDecimalRounding() throws Exception {
        String collection = collection("Drafts");
        ObjectNode rfq = message("R");
        field(rfq, 131, "");
        ObjectNode instrument = entry(rfq, 146);
        field(instrument, 107, "Description before required Symbol");
        field(instrument, 55, "");
        field(instrument, 38, "12.");
        field(instrument, 54, "");
        field(instrument, 60, "2026");
        ObjectNode party = entry(instrument, 453);
        field(party, 448, "");
        field(party, 447, "D");
        field(party, 452, "1");
        ObjectNode sub = entry(party, 802);
        field(sub, 523, "Nested sub ID");
        field(sub, 803, "2.");
        JsonNode savedRfq = mutate("POST", "/api/saved-requests", saveBody(collection, "Partial RFQ", rfq)).path("savedRequest");
        assertEquals(rfq, savedRfq.path("message"));
        assertEquals("", value(savedRfq.path("message"), 131));
        assertTrue(savedRfq.path("message").path("groups").get(0).path("entries").get(0).path("fields").findValues("tag").stream().noneMatch(tag -> tag.asInt() == 537));
        ObjectNode cancel = listDraft("");
        field(cancel, 60, "");
        JsonNode savedCancel = mutate("POST", "/api/saved-requests", saveBody(collection, "Partial cancel", cancel)).path("savedRequest");
        assertEquals(cancel, savedCancel.path("message"));
        ObjectNode order = message("D");
        field(order, 11, "EXACT-DRAFT");
        field(order, 38, "250.50000000000000000001");
        field(order, 18, "1 A");
        JsonNode savedOrder = mutate("POST", "/api/saved-requests", saveBody(collection, "Partial order", order)).path("savedRequest");
        assertEquals(order, savedOrder.path("message"));
        assertEquals("250.50000000000000000001", value(savedOrder.path("message"), 38));
        ObjectNode empty = message("R");
        JsonNode emptyRequest = mutate("POST", "/api/saved-requests", saveBody(collection, "Empty RFQ", empty)).path("savedRequest");
        assertEquals(empty, emptyRequest.path("message"));
        ObjectNode zeroEntries = message("R");
        zeroEntries.withArray("groups").addObject().put("tag", 146).putArray("entries");
        JsonNode zeroEntryRequest = mutate("POST", "/api/saved-requests", saveBody(collection, "Empty repeating group", zeroEntries)).path("savedRequest");
        assertEquals(zeroEntries, zeroEntryRequest.path("message"));
        JsonNode library = library();
        restart();
        assertEquals(library, library());
        for (JsonNode saved : List.of(savedRfq, savedCancel, savedOrder, emptyRequest, zeroEntryRequest)) assertEquals(saved, getSaved(saved.path("id").asText()));
    }

    @Test void collectionVariablesPersistExactlyWithIndependentNamesAndRevisionConflicts() throws Exception {
        String id = collection("Variables");
        assertTrue(container(library(), id).path("variables").isArray());
        ObjectNode patch = JSON.createObjectNode().put("expectedRevision", 1);
        var rows = patch.putArray("variables");
        rows.addObject().put("name", "symbol").put("value", " EUR/USD ");
        rows.addObject().put("name", "Symbol").put("value", "GBP/USD");
        rows.addObject().put("name", "quantity").put("value", "1000.000000001");
        rows.addObject().put("name", "blank").put("value", "");
        JsonNode beforeSession = snapshot();
        JsonNode updated = mutate("PUT", "/api/collections/" + id, patch).path("library");
        assertEquals(rows, container(updated, id).path("variables"));
        assertEquals("Variables", container(updated, id).path("name").asText());
        assertEquals(2, revision(updated, id));
        assertEquals(409, call("PUT", "/api/collections/" + id, patch).code);
        assertEquals(400, call("PUT", "/api/collections/" + id, JSON.createObjectNode().put("expectedRevision", 2)).code);
        assertEquals(updated, library());
        JsonNode renamed = mutate("PUT", "/api/collections/" + id, JSON.createObjectNode().put("expectedRevision", 2).put("name", " Renamed ")).path("library");
        assertEquals(rows, container(renamed, id).path("variables"));
        assertEquals("Renamed", container(renamed, id).path("name").asText());
        restart();
        assertEquals(renamed, library());
        assertEquals(beforeSession.path("status"), snapshot().path("status"));
        ObjectNode clear = JSON.createObjectNode().put("expectedRevision", 3).put("name", "Both properties"); clear.putArray("variables");
        assertTrue(container(mutate("PUT", "/api/collections/" + id, clear).path("library"), id).path("variables").isEmpty());
    }

    @Test void variableValidationRejectsDuplicatesInvalidNamesValuesAndUnknownPropertiesWithoutChanges() {
        String id = collection("Variable boundary");
        JsonNode before = library();
        var invalid = new java.util.ArrayList<ObjectNode>();
        invalid.add(JSON.createObjectNode().put("expectedRevision", 1).put("variables", false));
        for (String name : List.of("", "1quantity", " spaced ", "a".repeat(65), "a-b", "é")) {
            ObjectNode patch = JSON.createObjectNode().put("expectedRevision", 1);
            patch.putArray("variables").addObject().put("name", name).put("value", "valid"); invalid.add(patch);
        }
        for (String value : List.of("x".repeat(4097), "line\nbreak", "é", "\u007f", "\u0001")) {
            ObjectNode patch = JSON.createObjectNode().put("expectedRevision", 1);
            patch.putArray("variables").addObject().put("name", "value").put("value", value); invalid.add(patch);
        }
        ObjectNode duplicate = JSON.createObjectNode().put("expectedRevision", 1);
        duplicate.putArray("variables").addObject().put("name", "symbol").put("value", "a");
        duplicate.withArray("variables").addObject().put("name", "symbol").put("value", "b"); invalid.add(duplicate);
        ObjectNode unknown = duplicate.deepCopy(); ((ObjectNode) unknown.path("variables").get(0)).put("secret", true); invalid.add(unknown);
        ObjectNode missing = JSON.createObjectNode().put("expectedRevision", 1); missing.putArray("variables").addObject().put("name", "missing"); invalid.add(missing);
        ObjectNode excess = JSON.createObjectNode().put("expectedRevision", 1);
        for (int i = 0; i < 101; i++) excess.withArray("variables").addObject().put("name", "v" + i).put("value", ""); invalid.add(excess);
        for (ObjectNode patch : invalid) {
            assertEquals(400, call("PUT", "/api/collections/" + id, patch).code);
            assertEquals(before, library());
        }
        ObjectNode maximum = JSON.createObjectNode().put("expectedRevision", 1);
        for (int i = 0; i < 100; i++) maximum.withArray("variables").addObject().put("name", "v" + i).put("value", i == 0 ? "x".repeat(4096) : "");
        assertEquals(100, container(mutate("PUT", "/api/collections/" + id, maximum).path("library"), id).path("variables").size());
    }

    @Test void draftTemplatesRetainFlagsUnfinishedTokensAndExactValuesButLiveInputRemainsStrict() throws Exception {
        String id = collection("Templates");
        ObjectNode order = message("D");
        order.withArray("fields").addObject().put("tag", 11).put("value", "RFQ-{{symbol}}").put("template", true);
        order.withArray("fields").addObject().put("tag", 38).put("value", "{{" + "a".repeat(100) + "}}").put("template", true);
        order.withArray("fields").addObject().put("tag", 54).put("value", "{{unfinished").put("template", true);
        order.withArray("fields").addObject().put("tag", 18).put("value", "{{execInstruction}}").put("template", true);
        field(order, 55, "{{literal_braces}}");
        ObjectNode party = entry(order, 453);
        party.withArray("fields").addObject().put("tag", 447).put("value", "{{source}}").put("template", true);
        JsonNode saved = mutate("POST", "/api/saved-requests", saveBody(id, "Unfinished template", order)).path("savedRequest");
        assertEquals(order, saved.path("message"));
        restart(); assertEquals(saved, getSaved(saved.path("id").asText()));
        JsonNode validation = call("POST", "/api/messages/validate", order).body;
        assertFalse(validation.path("valid").asBoolean());
        assertEquals(11, validation.path("issue").path("tag").asInt());
        assertTrue(validation.path("issue").path("message").asText().contains("template"));
        assertEquals(400, call("POST", "/api/messages", order).code);
        for (JsonNode flag : List.of(JSON.getNodeFactory().booleanNode(false), JSON.getNodeFactory().textNode("true"), JSON.getNodeFactory().nullNode())) {
            ObjectNode malformed = order.deepCopy(); ((ObjectNode) malformed.path("fields").get(0)).set("template", flag);
            assertEquals(400, call("POST", "/api/saved-requests", saveBody(id, "Invalid flag", malformed)).code);
        }
        for (String value : List.of("x".repeat(4097), "bad\nvalue", "é")) {
            ObjectNode malformed = order.deepCopy(); ((ObjectNode) malformed.path("fields").get(0)).put("value", value);
            assertEquals(400, call("POST", "/api/saved-requests", saveBody(id, "Invalid text", malformed)).code);
        }
        ObjectNode sensitive = message("BE"); sensitive.withArray("fields").addObject().put("tag", 554).put("value", "{{password}}").put("template", true);
        assertEquals(400, call("POST", "/api/saved-requests", saveBody(id, "Sensitive template", sensitive)).code);
        ObjectNode literalEnum = order.deepCopy(); ((ObjectNode) literalEnum.path("fields").get(2)).remove("template");
        assertEquals(400, call("POST", "/api/saved-requests", saveBody(id, "Invalid literal enum", literalEnum)).code);
    }

    @Test void versionTwoTransfersRetainVariablesTemplatesAndLiteralBraces() {
        ObjectNode template = message("R");
        field(template, 131, "");
        ObjectNode instrument = entry(template, 146);
        instrument.withArray("fields").addObject().put("tag", 55).put("value", "{{symbol}}").put("template", true);
        instrument.withArray("fields").addObject().put("tag", 38).put("value", "{{quantity}}").put("template", true);
        ObjectNode document = transfer("Reusable", "Template", template).put("version", 2);
        ObjectNode collection = (ObjectNode) document.path("collections").get(0);
        collection.putArray("variables").addObject().put("name", "symbol").put("value", "EUR/USD");
        collection.withArray("variables").addObject().put("name", "quantity").put("value", "1000.000000001");
        collection.withArray("variables").addObject().put("name", "blank").put("value", "");
        collection.withArray("variables").addObject().put("name", "singleExpansion").put("value", "{{symbol}}");
        document.withArray("collections").addObject().put("name", "Empty").putArray("requests");
        ((ObjectNode) document.path("collections").get(1)).putArray("variables");
        JsonNode result = mutate("POST", "/api/collections/import", document);
        assertEquals(document.deepCopy().put("format", "pabumo-collections"), call("GET", "/api/collections/export", null).body);
        JsonNode saved = getSaved(result.path("library").path("collections").get(0).path("requests").get(0).path("id").asText());
        assertEquals(template, saved.path("message"));
        JsonNode before = library();
        ObjectNode unsupportedVersion = document.deepCopy().put("version", 1);
        assertEquals(400, call("POST", "/api/collections/import", unsupportedVersion).code);
        ObjectNode missingVariables = document.deepCopy(); ((ObjectNode) missingVariables.path("collections").get(1)).remove("variables");
        assertEquals(400, call("POST", "/api/collections/import", missingVariables).code);
        ObjectNode duplicateVariable = document.deepCopy(); ((ObjectNode) duplicateVariable.path("collections").get(0)).withArray("variables").addObject().put("name", "symbol").put("value", "second");
        assertEquals(400, call("POST", "/api/collections/import", duplicateVariable).code);
        assertEquals(before, library());
        ObjectNode literalDraft = message("R"); ObjectNode literalInstrument = entry(literalDraft, 146); field(literalInstrument, 55, "{{symbol}}");
        JsonNode imported = mutate("POST", "/api/collections/import", transfer("Literal", "Literal braces", literalDraft));
        JsonNode copy = imported.path("library").path("collections").get(2);
        assertTrue(copy.path("variables").isEmpty());
        assertEquals(literalDraft, getSaved(copy.path("requests").get(0).path("id").asText()).path("message"));
    }

    @Test void invalidSavedVariableDataFailsClosedWithoutReplacingTheDatabase() throws Exception {
        String id = collection("Invalid variables");
        service.close();
        try (Connection database = database(); var statement = database.prepareStatement("UPDATE collections SET variables_json=? WHERE id=?")) {
            statement.setString(1, "[{\"name\":\"1invalid\",\"value\":\"preserve\"}]"); statement.setString(2, id); statement.executeUpdate();
        }
        byte[] bytes = Files.readAllBytes(data().resolve("pabumo.db"));
        assertThrows(java.io.IOException.class, () -> new FixEngineService(data()));
        assertArrayEquals(bytes, Files.readAllBytes(data().resolve("pabumo.db")));
    }

    @Test void onlyCurrentCollectionFormatAndVersionAreAccepted() {
        ObjectNode draft = message("R");
        field(draft, 131, "Exact draft");
        field(entry(draft, 146), 55, "EUR/USD");
        ObjectNode document = transfer("Current", "Exact draft", draft);
        JsonNode imported = mutate("POST", "/api/collections/import", document);
        JsonNode saved = imported.path("library").path("collections").get(0);
        assertEquals(draft, getSaved(saved.path("requests").get(0).path("id").asText()).path("message"));
        JsonNode before = library();
        for (int version : List.of(0, 1, 3)) {
            assertEquals(400, call("POST", "/api/collections/import", document.deepCopy().put("version", version)).code);
            assertEquals(before, library());
        }
        for (String format : List.of("other-collections", "PABUMO-collections", "pabumo-collections ")) {
            assertEquals(400, call("POST", "/api/collections/import", document.deepCopy().put("format", format)).code);
            assertEquals(before, library());
        }
        assertEquals("pabumo-collections", call("GET", "/api/collections/export", null).body.path("format").asText());
    }

    @Test void nativeTransfersRoundTripPartialDraftsEmptyCollectionsAndDuplicateNamesWithFreshIds() throws Exception {
        String originalId = collection("Same name");
        collection("Empty");
        ObjectNode partial = message("R");
        field(partial, 131, "");
        ObjectNode instrument = entry(partial, 146);
        field(instrument, 55, ""); field(instrument, 38, "250.50000000000000000001");
        ObjectNode party = entry(instrument, 453);
        field(party, 448, ""); field(party, 447, "D"); field(party, 452, "1");
        ObjectNode sub = entry(party, 802);
        field(sub, 523, "Nested sub ID"); field(sub, 803, "2.");
        JsonNode originalRequest = mutate("POST", "/api/saved-requests", saveBody(originalId, "Same request", partial)).path("savedRequest");
        mutate("POST", "/api/saved-requests", saveBody(originalId, "Same request", listDraft("")));
        JsonNode beforeSnapshot = snapshot();
        JsonNode exported = call("GET", "/api/collections/export", null).body;
        assertEquals("pabumo-collections", exported.path("format").asText());
        assertEquals(2, exported.path("version").asInt());
        assertEquals(Set.of("format", "version", "collections"), keys(exported));
        assertEquals(2, exported.path("collections").size());
        JsonNode selected = call("GET", "/api/collections/" + originalId + "/export", null).body;
        assertEquals(1, selected.path("collections").size());
        assertEquals(exported.path("collections").get(0), selected.path("collections").get(0));
        assertEquals(Set.of("name", "variables", "requests"), keys(selected.path("collections").get(0)));
        assertTrue(selected.path("collections").get(0).path("variables").isEmpty());
        JsonNode exportedRequest = selected.path("collections").get(0).path("requests").get(0);
        assertEquals(Set.of("name", "message"), keys(exportedRequest));
        assertEquals(partial, exportedRequest.path("message"));
        assertEquals(404, call("GET", "/api/collections/missing/export", null).code);
        JsonNode imported = mutate("POST", "/api/collections/import", exported);
        assertEquals(2, imported.path("imported").path("collections").asInt());
        assertEquals(2, imported.path("imported").path("requests").asInt());
        assertEquals(4, imported.path("library").path("collections").size());
        JsonNode copy = imported.path("library").path("collections").get(2);
        assertEquals("Same name", copy.path("name").asText());
        assertNotEquals(originalId, copy.path("id").asText());
        assertEquals(1, copy.path("revision").asInt());
        assertNotEquals(originalRequest.path("id"), copy.path("requests").get(0).path("id"));
        assertEquals(partial, getSaved(copy.path("requests").get(0).path("id").asText()).path("message"));
        assertEquals(originalRequest, getSaved(originalRequest.path("id").asText()));
        JsonNode reexported = call("GET", "/api/collections/" + copy.path("id").asText() + "/export", null).body;
        assertEquals(selected, reexported);
        assertEquals(beforeSnapshot, snapshot());
        JsonNode beforeRestart = library();
        restart();
        assertEquals(beforeRestart, library());
        assertEquals(reexported, call("GET", "/api/collections/" + copy.path("id").asText() + "/export", null).body);
    }

    @Test void importedCredentialsAreClearedBeforeSqliteAndExportsNeverContainThem() throws Exception {
        ObjectNode user = message("BE");
        field(user, 923, "USER"); field(user, 924, "3"); field(user, 553, "tester");
        field(user, 554, "import-old-password-secret"); field(user, 925, "import-new-password-secret");
        ObjectNode document = transfer("Credentials", "Credential draft", user);
        String original = document.toString();
        JsonNode imported = mutate("POST", "/api/collections/import", document);
        JsonNode summary = imported.path("library").path("collections").get(0).path("requests").get(0);
        JsonNode saved = getSaved(summary.path("id").asText());
        assertEquals("", value(saved.path("message"), 554));
        assertEquals("", value(saved.path("message"), 925));
        assertEquals(original, document.toString(), "Redaction cannot change the caller's document");
        JsonNode exported = call("GET", "/api/collections/export", null).body;
        assertFalse(exported.toString().contains("password-secret"));
        assertEquals("", value(exported.path("collections").get(0).path("requests").get(0).path("message"), 554));
        try (var files = Files.walk(data())) {
            for (Path file : files.filter(Files::isRegularFile).toList()) assertFalse(new String(Files.readAllBytes(file), StandardCharsets.ISO_8859_1).contains("password-secret"), file.toString());
        }
        restart();
        assertEquals(saved, getSaved(summary.path("id").asText()));
    }

    @Test void nativeImportsPreserveNameWhitespaceButRejectRawLengthAndControlCharacters() {
        ObjectNode document = transfer(" Collection name ", " Request name ", listDraft(""));
        JsonNode imported = mutate("POST", "/api/collections/import", document);
        JsonNode collection = imported.path("library").path("collections").get(0);
        assertEquals(" Collection name ", collection.path("name").asText());
        assertEquals(" Request name ", collection.path("requests").get(0).path("name").asText());
        ObjectNode exportedDocument = document.deepCopy().put("format", "pabumo-collections").put("version", 2);
        ((ObjectNode) exportedDocument.path("collections").get(0)).putArray("variables");
        assertEquals(exportedDocument, call("GET", "/api/collections/export", null).body);
        for (String name : List.of(" ".repeat(120) + "x", "\tTrimmed control", "Trailing control\r")) {
            assertEquals(400, call("POST", "/api/collections/import", transfer(name, "Request", listDraft(""))).code);
            assertEquals(400, call("POST", "/api/collections/import", transfer("Collection", name, listDraft(""))).code);
        }
        assertEquals(imported.path("library"), library());
    }

    @Test void malformedNativeDocumentsRejectTheEntireImportAndDatabaseFailuresRollBackAllInserts() throws Exception {
        collection("Preserved");
        JsonNode before = library(), snapshot = snapshot();
        ObjectNode valid = transfer("Imported", "Imported request", listDraft("DRAFT"));
        var invalid = new java.util.ArrayList<ObjectNode>();
        invalid.add(valid.deepCopy().put("format", "other"));
        invalid.add(valid.deepCopy().put("version", 3));
        invalid.add(valid.deepCopy().put("version", "1"));
        invalid.add(valid.deepCopy().put("version", 1.0));
        invalid.add(valid.deepCopy().put("unknown", true));
        invalid.add(valid.deepCopy().put("collections", "not an array"));
        ObjectNode unknownCollection = valid.deepCopy();
        ((ObjectNode) unknownCollection.path("collections").get(0)).put("id", "not imported"); invalid.add(unknownCollection);
        ObjectNode unknownRequest = valid.deepCopy();
        ((ObjectNode) unknownRequest.path("collections").get(0).path("requests").get(0)).put("revision", 1); invalid.add(unknownRequest);
        for (String name : List.of(" ", "x".repeat(121), "line\nbreak")) {
            ObjectNode bad = valid.deepCopy(); ((ObjectNode) bad.path("collections").get(0)).put("name", name); invalid.add(bad);
        }
        ObjectNode badLater = valid.deepCopy();
        ObjectNode badMessage = listDraft("BAD"); field(badMessage, 49, "SESSION-TAG");
        badLater.withArray("collections").add(transfer("Later", "Invalid", badMessage).path("collections").get(0)); invalid.add(badLater);
        ObjectNode missingRequests = valid.deepCopy(); ((ObjectNode) missingRequests.path("collections").get(0)).remove("requests"); invalid.add(missingRequests);
        ObjectNode malformedEntries = valid.deepCopy(); ((ObjectNode) malformedEntries.path("collections").get(0)).put("requests", false); invalid.add(malformedEntries);
        for (ObjectNode document : invalid) {
            assertEquals(400, call("POST", "/api/collections/import", document).code, document.toString());
            assertEquals(before, library());
        }
        ((ObjectNode) valid.path("collections").get(0)).withArray("requests").addObject().put("name", "Reject").set("message", listDraft("LATER"));
        try (Connection database = database(); var statement = database.createStatement()) {
            statement.execute("CREATE TRIGGER reject_import_request BEFORE INSERT ON saved_requests WHEN NEW.name='Reject' BEGIN SELECT RAISE(ABORT, 'private import failure'); END");
        }
        Reply failed = call("POST", "/api/collections/import", valid);
        assertEquals(503, failed.code);
        assertFalse(failed.body.toString().contains("private import failure"));
        assertEquals(before, library(), "A later request failure must roll back its collection and the first request");
        assertEquals(snapshot, snapshot());
    }

    @Test @Timeout(60) void nativeCapacityChecksAndImportOnlyBodyLimitPreventPartialWrites() {
        ObjectNode document = JSON.createObjectNode().put("format", "pabumo-collections").put("version", 2);
        for (int i = 0; i < 98; i++) { ObjectNode empty = document.withArray("collections").addObject().put("name", "Empty " + i); empty.putArray("variables"); empty.putArray("requests"); }
        mutate("POST", "/api/collections/import", document);
        ObjectNode populated = transfer("Requests", "First", listDraft(""));
        var children = ((ObjectNode) populated.path("collections").get(0)).withArray("requests");
        for (int i = 1; i < 1000; i++) children.addObject().put("name", "Request " + i).set("message", listDraft(""));
        assertTrue(populated.toString().getBytes(StandardCharsets.UTF_8).length > 65_536);
        mutate("POST", "/api/collections/import", populated);
        collection("Hundredth");
        JsonNode full = library();
        assertEquals(409, call("POST", "/api/collections/import", transfer("Over", "Extra", listDraft(""))).code);
        assertEquals(full, library());
        JsonNode first = full.path("collections").get(0);
        mutate("DELETE", "/api/collections/" + first.path("id").asText(), JSON.createObjectNode().put("expectedRevision", first.path("revision").asLong()));
        JsonNode before = library();
        Reply overRequests = call("POST", "/api/collections/import", transfer("Over", "Extra", listDraft("")));
        assertEquals(409, overRequests.code);
        assertTrue(overRequests.body.path("error").asText().contains("requests"));
        assertEquals(before, library());
        ObjectNode tooManyCollections = document.deepCopy();
        for (int i = 98; i < 101; i++) tooManyCollections.withArray("collections").addObject().put("name", "Extra " + i).putArray("requests");
        assertEquals(409, call("POST", "/api/collections/import", tooManyCollections).code);
        children.addObject().put("name", "Thousand and first").set("message", listDraft(""));
        assertEquals(409, call("POST", "/api/collections/import", populated).code);
        assertEquals(413, rawCall("POST", "/api/collections/import", " ".repeat(64 * 1024 * 1024 + 1)).code);
        assertEquals(413, rawCall("POST", "/api/collections", " ".repeat(65_537)).code);
        assertEquals(before, library());
    }

    @Test void anImportedRequestCannotExceed64KiBEvenInsideAnAllowedLargerDocument() {
        ObjectNode large = message("R");
        for (int i = 0; i < 100; i++) {
            ObjectNode instrument = entry(large, 146);
            field(instrument, 55, "SYMBOL-" + i); field(instrument, 107, "d".repeat(700));
        }
        JsonNode before = library();
        assertEquals(413, call("POST", "/api/collections/import", transfer("Large", "Too large", large)).code);
        assertEquals(before, library());
    }

    @Test void transfersWhileLoggedOnLeaveTheSessionAndTrafficUnchanged() throws Exception {
        int port = freePort();
        assertEquals(200, call("PUT", "/api/config", JSON.createObjectNode().put("port", port).put("heartbeatInterval", 30)).code);
        try (FixPeer peer = new FixPeer(port)) {
            peer.start(); action("start");
            await(() -> loggedOn() && peer.loggedOn());
            JsonNode before = snapshot();
            JsonNode result = mutate("POST", "/api/collections/import", transfer("Live transfer", "Incomplete", listDraft("")));
            String collection = result.path("library").path("collections").get(0).path("id").asText();
            assertEquals(200, call("GET", "/api/collections/export", null).code);
            assertEquals(200, call("GET", "/api/collections/" + collection + "/export", null).code);
            assertTrue(peer.applications.isEmpty());
            assertEquals(before, snapshot());
        }
    }

    @Test void exportsUseOneConsistentSnapshotWhileAnotherDatabaseConnectionUpdatesRequests() throws Exception {
        ObjectNode document = transfer("Concurrent export", "Generation 0", listDraft(""));
        var requests = ((ObjectNode) document.path("collections").get(0)).withArray("requests");
        for (int i = 1; i < 30; i++) requests.addObject().put("name", "Generation 0").set("message", listDraft(""));
        mutate("POST", "/api/collections/import", document);
        try (var executor = java.util.concurrent.Executors.newSingleThreadExecutor()) {
            var writer = executor.submit(() -> {
                try (Connection database = database(); var statement = database.createStatement()) {
                    statement.execute("PRAGMA busy_timeout=5000");
                    for (int i = 1; i <= 100; i++) statement.executeUpdate("UPDATE saved_requests SET name='Generation " + i + "'");
                }
                return null;
            });
            for (int i = 0; i < 30; i++) {
                Reply exported = call("GET", "/api/collections/export", null);
                assertEquals(200, exported.code);
                var names = new java.util.HashSet<String>();
                JsonNode rows = exported.body.path("collections").get(0).path("requests");
                assertEquals(30, rows.size());
                rows.forEach(row -> names.add(row.path("name").asText()));
                assertEquals(1, names.size(), "A portable export cannot combine requests from different database snapshots");
            }
            writer.get(10, java.util.concurrent.TimeUnit.SECONDS);
        }
    }

    @Test void concurrentUpdatesAllowOneRevisionToCommitAndRejectEveryStaleWriter() throws Exception {
        String collection = collection("Two tabs");
        JsonNode saved = mutate("POST", "/api/saved-requests", saveBody(collection, "Original", listDraft("CONCURRENT"))).path("savedRequest");
        JsonNode snapshot = snapshot();
        var gate = new java.util.concurrent.CountDownLatch(1);
        try (var executor = java.util.concurrent.Executors.newVirtualThreadPerTaskExecutor()) {
            var results = new java.util.ArrayList<java.util.concurrent.Future<Reply>>();
            for (int i = 0; i < 8; i++) {
                String name = "Writer " + i;
                results.add(executor.submit(() -> {
                    gate.await();
                    return call("PUT", "/api/saved-requests/" + saved.path("id").asText(), JSON.createObjectNode().put("name", name).put("expectedRevision", 1));
                }));
            }
            gate.countDown();
            int accepted = 0, conflicts = 0;
            for (var result : results) {
                int code = result.get(10, java.util.concurrent.TimeUnit.SECONDS).code;
                if (code == 200) accepted++;
                else if (code == 409) conflicts++;
                else fail("Unexpected concurrent update status " + code);
            }
            assertEquals(1, accepted);
            assertEquals(7, conflicts);
        }
        assertEquals(2, getSaved(saved.path("id").asText()).path("revision").asInt());
        assertEquals(3, revision(library(), collection));
        assertEquals(snapshot, snapshot());
    }

    @Test void draftValidationProtectsSchemaAndEnumsWithoutRequiringSendCompleteness() {
        String collection = collection("Validated drafts");
        JsonNode before = library();
        for (String type : List.of("A", "0", "UNKNOWN")) assertEquals(400, call("POST", "/api/saved-requests", saveBody(collection, "Bad", message(type))).code);
        for (int tag : new int[]{8, 9, 10, 34, 35, 49, 52, 56, 146, 107, 354, 355, 99999}) {
            ObjectNode bad = listDraft("VALID");
            field(bad, tag, "");
            assertEquals(400, call("POST", "/api/saved-requests", saveBody(collection, "Bad", bad)).code, "Tag " + tag);
        }
        ObjectNode duplicate = listDraft("VALID");
        field(duplicate, 66, "");
        assertEquals(400, call("POST", "/api/saved-requests", saveBody(collection, "Bad", duplicate)).code);
        ObjectNode invalidEnum = message("D");
        field(invalidEnum, 18, "1 !");
        assertEquals(400, call("POST", "/api/saved-requests", saveBody(collection, "Bad", invalidEnum)).code);
        ObjectNode invalidAscii = listDraft("VALID");
        field(invalidAscii, 58, "Line\nbreak");
        assertEquals(400, call("POST", "/api/saved-requests", saveBody(collection, "Bad", invalidAscii)).code);
        ObjectNode wrongValue = listDraft("VALID");
        wrongValue.withArray("fields").addObject().put("tag", 60).put("value", 123);
        assertEquals(400, call("POST", "/api/saved-requests", saveBody(collection, "Bad", wrongValue)).code);
        assertEquals(before, library());
    }

    @Test void savedSecretsNeverReachSqliteAndConnectionPasswordsRemainInMemoryOnly() throws Exception {
        String collection = collection("Credentials");
        ObjectNode user = message("BE");
        field(user, 923, "DRAFT-USER");
        field(user, 924, "3");
        field(user, 553, "tester");
        field(user, 554, "collection-old|password-secret");
        field(user, 925, "collection-new|password-secret");
        JsonNode saved = mutate("POST", "/api/saved-requests", saveBody(collection, "User request", user)).path("savedRequest");
        assertEquals("", value(saved.path("message"), 554));
        assertEquals("", value(saved.path("message"), 925));
        ObjectNode config = JSON.createObjectNode().put("username", "configured-user").put("senderCompId", "PRESERVED")
                .put("password", "connection-password-secret").put("tlsTrustStorePassword", "connection-trust-secret")
                .put("tlsKeyStorePassword", "connection-key-secret");
        assertEquals(200, call("PUT", "/api/config", config).code);
        assertTrue(call("GET", "/api/config", null).body.path("hasPassword").asBoolean());
        restart();
        assertEquals(saved, getSaved(saved.path("id").asText()));
        JsonNode reloaded = call("GET", "/api/config", null).body;
        assertEquals("PRESERVED", reloaded.path("senderCompId").asText());
        assertEquals("configured-user", reloaded.path("username").asText());
        for (String key : List.of("hasPassword", "hasTrustStorePassword", "hasKeyStorePassword")) assertFalse(reloaded.path(key).asBoolean());
        assertFalse(Files.exists(data().resolve("config.json")), "Fresh SQLite installations must not create a JSON configuration file");
        assertEquals("SQLite format 3\u0000", new String(Files.readAllBytes(data().resolve("pabumo.db")), 0, 16, StandardCharsets.US_ASCII));
        try (Connection database = database(); var statement = database.createStatement()) {
            database.setAutoCommit(false);
            statement.executeUpdate("UPDATE app_config SET payload=payload||' ' WHERE id=1");
            assertTrue(Files.exists(data().resolve("pabumo.db-journal")), "Inspect the actual SQLite journal while a write is in progress");
            try (var files = Files.walk(data())) {
                for (Path file : files.filter(Files::isRegularFile).toList()) {
                    String stored = new String(Files.readAllBytes(file), StandardCharsets.ISO_8859_1);
                    for (String secret : List.of("collection-old|password-secret", "collection-new|password-secret", "connection-password-secret", "connection-trust-secret", "connection-key-secret")) assertFalse(stored.contains(secret), file.toString());
                    Set<PosixFilePermission> permissions = Files.getPosixFilePermissions(file);
                    assertTrue(permissions.contains(PosixFilePermission.OWNER_READ));
                    assertTrue(permissions.contains(PosixFilePermission.OWNER_WRITE));
                    assertTrue(permissions.stream().noneMatch(permission -> permission.name().startsWith("GROUP_") || permission.name().startsWith("OTHERS_")), file.toString());
                }
            }
            database.rollback();
        }
    }

    @Test void configurationJsonIsNeverImportedAndExistingDatabaseRemainsAuthoritative() throws Exception {
        Path json = data().resolve("config.json");
        Files.writeString(json, "{\"senderCompId\":\"UNSUPPORTED-SENDER\",\"port\":1}");
        JsonNode before = snapshot().path("config").deepCopy();
        restart();
        assertEquals(before, snapshot().path("config"));
        service.close();
        for (String suffix : List.of("", "-journal", "-wal", "-shm")) Files.deleteIfExists(data().resolve("pabumo.db" + suffix));
        byte[] unchanged = Files.readAllBytes(json);
        assertThrows(java.io.IOException.class, () -> new FixEngineService(data()));
        assertArrayEquals(unchanged, Files.readAllBytes(json));
        assertFalse(Files.exists(data().resolve("pabumo.db")));
    }

    @Test void libraryActionsWorkWhileLoggedOnAndNeverTransmitOrBypassSendValidation() throws Exception {
        int port = freePort();
        assertEquals(200, call("PUT", "/api/config", JSON.createObjectNode().put("port", port).put("heartbeatInterval", 30)).code);
        try (FixPeer peer = new FixPeer(port)) {
            peer.start();
            assertEquals(200, action("start").code);
            await(() -> loggedOn() && peer.loggedOn());
            int before = snapshot().path("status").path("senderSequence").asInt();
            String collection = collection("Live session");
            ObjectNode incomplete = listDraft("");
            field(incomplete, 60, "2026");
            JsonNode saved = mutate("POST", "/api/saved-requests", saveBody(collection, "Incomplete", incomplete)).path("savedRequest");
            assertEquals(400, call("POST", "/api/messages", saved.path("message")).code);
            JsonNode renamed = mutate("PUT", "/api/saved-requests/" + saved.path("id").asText(),
                    JSON.createObjectNode().put("name", "Renamed while logged on").put("expectedRevision", 1)).path("savedRequest");
            assertEquals(2, renamed.path("revision").asInt());
            assertEquals(before, snapshot().path("status").path("senderSequence").asInt());
            assertTrue(peer.applications.isEmpty());
            assertTrue(snapshot().path("requests").isEmpty());
            assertTrue(loggedOn());
            JsonNode beforeFailure = snapshot();
            JsonNode beforeLibrary = library();
            try (Connection database = database(); var statement = database.createStatement()) {
                statement.execute("CREATE TRIGGER fail_live_write BEFORE INSERT ON collections BEGIN SELECT RAISE(ABORT, 'live fixture'); END");
            }
            assertEquals(503, call("POST", "/api/collections", JSON.createObjectNode().put("name", "Write fails")).code);
            assertEquals(beforeLibrary, library());
            assertEquals(beforeFailure, snapshot());
            assertTrue(loggedOn());
            try (Connection database = database(); var statement = database.createStatement()) { statement.execute("DROP TRIGGER fail_live_write"); }
            assertEquals(200, action("stop").code);
            mutate("DELETE", "/api/collections/" + collection, JSON.createObjectNode().put("expectedRevision", 3));
            assertTrue(library().path("collections").isEmpty());
        }
    }

    @Test @Timeout(60) void namesRevisionsAndGlobalCapacityLimitsRejectWithoutPartialWrites() throws Exception {
        for (String name : List.of("", "   ", "a".repeat(121), "line\nbreak")) assertEquals(400, call("POST", "/api/collections", JSON.createObjectNode().put("name", name)).code);
        String id = collection("a".repeat(120));
        for (JsonNode revision : List.of(JSON.nullNode(), JSON.getNodeFactory().numberNode(0), JSON.getNodeFactory().numberNode(-1), JSON.getNodeFactory().textNode("1"))) {
            ObjectNode update = JSON.createObjectNode().put("name", "Invalid revision");
            if (!revision.isNull()) update.set("expectedRevision", revision);
            assertEquals(400, call("PUT", "/api/collections/" + id, update).code);
        }
        assertEquals(404, call("GET", "/api/saved-requests/missing", null).code);
        assertEquals(404, call("POST", "/api/saved-requests", saveBody("missing", "Missing parent", listDraft("A"))).code);
        for (String name : List.of("", "   ", "a".repeat(121), "line\nbreak")) assertEquals(400, call("POST", "/api/saved-requests", saveBody(id, name, listDraft("A"))).code);
        String timestamp = Instant.now().toString();
        try (Connection database = database()) {
            database.setAutoCommit(false);
            try (var insert = database.prepareStatement("INSERT INTO collections(id,name,revision,created_at,updated_at) VALUES(?,?,1,?,?)")) {
                for (int i = 0; i < 98; i++) {
                    insert.setString(1, "CAPACITY-COLLECTION-" + i); insert.setString(2, "Seed " + i);
                    insert.setString(3, timestamp); insert.setString(4, timestamp); insert.addBatch();
                }
                insert.executeBatch();
            }
            database.commit();
        }
        collection("Hundredth");
        assertEquals(100, library().path("collections").size());
        assertEquals(409, call("POST", "/api/collections", JSON.createObjectNode().put("name", "Over collection capacity")).code);
        try (Connection database = database()) {
            database.setAutoCommit(false);
            try (var insert = database.prepareStatement("INSERT INTO saved_requests(id,collection_id,name,msg_type,revision,created_at,updated_at,message_json) VALUES(?,?,?,'K',1,?,?,?)")) {
                for (int i = 0; i < 999; i++) {
                    insert.setString(1, "CAPACITY-REQUEST-" + i); insert.setString(2, id); insert.setString(3, "Seed " + i);
                    insert.setString(4, timestamp); insert.setString(5, timestamp); insert.setString(6, listDraft("SEED").toString()); insert.addBatch();
                }
                insert.executeBatch();
            }
            database.commit();
        }
        mutate("POST", "/api/saved-requests", saveBody(id, "Thousandth", listDraft("LAST")));
        assertEquals(1000, library().path("collections").findValues("requests").stream().mapToInt(JsonNode::size).sum());
        JsonNode before = library();
        assertEquals(409, call("POST", "/api/saved-requests", saveBody(id, "Over request capacity", listDraft("NO"))).code);
        assertEquals(before, library());
    }

    @Test void databaseFailuresRollBackMovesAndCascadeDeletesWithoutChangingTheEngine() throws Exception {
        String first = collection("Source");
        String second = collection("Destination");
        JsonNode saved = mutate("POST", "/api/saved-requests", saveBody(first, "Stored", listDraft("ATOMIC"))).path("savedRequest");
        String id = saved.path("id").asText();
        JsonNode library = library();
        JsonNode snapshot = snapshot();
        try (Connection database = database(); var statement = database.createStatement()) {
            statement.execute("CREATE TRIGGER reject_parent_update BEFORE UPDATE ON collections WHEN OLD.id='" + second + "' BEGIN SELECT RAISE(ABORT, 'test failure must not reach users'); END");
        }
        Reply failed = call("PUT", "/api/saved-requests/" + id, JSON.createObjectNode().put("collectionId", second).put("expectedRevision", 1));
        assertEquals(503, failed.code);
        assertFalse(failed.body.toString().contains("test failure must not reach users"));
        assertEquals(library, library());
        assertEquals(saved, getSaved(id));
        assertEquals(snapshot, snapshot());
        try (Connection database = database(); var statement = database.createStatement()) { statement.execute("DROP TRIGGER reject_parent_update"); }
        JsonNode moved = mutate("PUT", "/api/saved-requests/" + id, JSON.createObjectNode().put("collectionId", second).put("expectedRevision", 1));
        assertEquals(2, moved.path("savedRequest").path("revision").asInt());
        assertEquals(3, revision(moved.path("library"), first));
        assertEquals(2, revision(moved.path("library"), second));
        try (Connection database = database(); var statement = database.createStatement()) {
            statement.execute("CREATE TRIGGER reject_cascade BEFORE DELETE ON saved_requests BEGIN SELECT RAISE(ABORT, 'delete failure'); END");
        }
        assertEquals(503, call("DELETE", "/api/collections/" + second, JSON.createObjectNode().put("expectedRevision", 2)).code);
        assertEquals(moved.path("library"), library());
        assertEquals(moved.path("savedRequest"), getSaved(id));
        assertEquals(snapshot, snapshot());
        try (Connection database = database(); var statement = database.createStatement()) { statement.execute("DROP TRIGGER reject_cascade"); }
        mutate("DELETE", "/api/collections/" + second, JSON.createObjectNode().put("expectedRevision", 2));
        assertEquals(404, call("GET", "/api/saved-requests/" + id, null).code);
    }

    @Test void corruptDatabaseFailsWithoutReplacementOrJsonFallback() throws Exception {
        service.close();
        Path database = data().resolve("pabumo.db");
        byte[] valid = Files.readAllBytes(database);
        Files.writeString(data().resolve("config.json"), "{\"senderCompId\":\"FALLBACK-MUST-NOT-LOAD\"}");
        for (byte[] corrupt : List.of("not a SQLite database; preserve this fixture".getBytes(StandardCharsets.US_ASCII), new byte[0], java.util.Arrays.copyOf(valid, 101))) {
            Files.write(database, corrupt);
            assertThrows(java.io.IOException.class, () -> new FixEngineService(data()));
            assertArrayEquals(corrupt, Files.readAllBytes(database));
        }
    }

    @Test void newerDatabaseSchemaFailsWithoutDeletingExistingData() throws Exception {
        String collection = collection("Future version");
        JsonNode saved = mutate("POST", "/api/saved-requests", saveBody(collection, "Preserved", listDraft("FUTURE"))).path("savedRequest");
        service.close();
        try (Connection database = database(); var statement = database.createStatement()) { statement.execute("PRAGMA user_version=4"); }
        byte[] previous = Files.readAllBytes(data().resolve("pabumo.db"));
        assertThrows(java.io.IOException.class, () -> new FixEngineService(data()));
        assertArrayEquals(previous, Files.readAllBytes(data().resolve("pabumo.db")));
        try (Connection database = database(); var statement = database.createStatement(); var rows = statement.executeQuery("SELECT message_json FROM saved_requests WHERE id='" + saved.path("id").asText() + "'")) {
            assertTrue(rows.next());
            assertEquals(saved.path("message"), JSON.readTree(rows.getString(1)));
        }
    }

    private void restart() throws Exception {
        if (service != null) service.close();
        service = new FixEngineService(data());
        service.startHttp(0);
    }
    private Path data() { return temporary.resolve("service"); }
    private Connection database() throws Exception { return DriverManager.getConnection("jdbc:sqlite:" + data().resolve("pabumo.db")); }
    private String collection(String name) {
        JsonNode result = mutate("POST", "/api/collections", JSON.createObjectNode().put("name", name));
        JsonNode created = result.path("collection");
        assertFalse(created.path("id").asText().isEmpty());
        assertEquals(name.trim(), created.path("name").asText());
        assertEquals(1, created.path("revision").asInt());
        assertEquals(created, container(result.path("library"), created.path("id").asText()));
        return created.path("id").asText();
    }
    private static JsonNode container(JsonNode library, String id) {
        for (JsonNode collection : library.path("collections")) if (id.equals(collection.path("id").asText())) return collection;
        throw new AssertionError("Missing collection " + id);
    }
    private static int revision(JsonNode library, String id) { return container(library, id).path("revision").asInt(); }
    private JsonNode getSaved(String id) { Reply reply = call("GET", "/api/saved-requests/" + id, null); assertEquals(200, reply.code, reply.body.toString()); return reply.body; }
    private JsonNode library() { Reply reply = call("GET", "/api/collections", null); assertEquals(200, reply.code, reply.body.toString()); return reply.body; }
    private JsonNode mutate(String method, String route, JsonNode body) { Reply reply = call(method, route, body); assertEquals(200, reply.code, reply.body.toString()); return reply.body; }
    private static ObjectNode saveBody(String collection, String name, JsonNode message) {
        ObjectNode body = JSON.createObjectNode().put("name", name).put("collectionId", collection); body.set("message", message); return body;
    }
    private static ObjectNode message(String type) { ObjectNode result = JSON.createObjectNode().put("msgType", type); result.putArray("fields"); result.putArray("groups"); return result; }
    private static ObjectNode listDraft(String id) { ObjectNode result = message("K"); field(result, 66, id); return result; }
    private static void field(ObjectNode node, int tag, String value) { node.withArray("fields").addObject().put("tag", tag).put("value", value); }
    private static ObjectNode entry(ObjectNode node, int tag) {
        ObjectNode group = null;
        for (JsonNode existing : node.withArray("groups")) if (existing.path("tag").asInt() == tag) group = (ObjectNode) existing;
        if (group == null) { group = node.withArray("groups").addObject().put("tag", tag); group.putArray("entries"); }
        ObjectNode result = group.withArray("entries").addObject(); result.putArray("fields"); result.putArray("groups"); return result;
    }
    private static String value(JsonNode message, int tag) { for (JsonNode field : message.path("fields")) if (field.path("tag").asInt() == tag) return field.path("value").asText(); return ""; }
    private JsonNode snapshot() { return call("GET", "/api/session", null).body; }
    private boolean loggedOn() { return snapshot().path("status").path("loggedOn").asBoolean(); }
    private Reply action(String name) { return call("POST", "/api/session/" + name, JSON.createObjectNode()); }
    private Reply call(String method, String route, JsonNode body) {
        return rawCall(method, route, body == null ? null : body.toString());
    }
    private Reply rawCall(String method, String route, String body) {
        try {
            HttpRequest.Builder request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + service.httpPort() + route)).timeout(Duration.ofSeconds(8));
            if (body != null) request.header("Content-Type", "application/json");
            request.method(method, body == null ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofString(body));
            HttpResponse<String> result = client.send(request.build(), HttpResponse.BodyHandlers.ofString());
            return new Reply(result.statusCode(), JSON.readTree(result.body()));
        } catch (Exception e) { throw new IllegalStateException(method + " " + route, e); }
    }
    private static Set<String> keys(JsonNode node) { Set<String> keys = new java.util.HashSet<>(); node.fieldNames().forEachRemaining(keys::add); return keys; }
    private static ObjectNode transfer(String collectionName, String requestName, ObjectNode message) {
        ObjectNode document = JSON.createObjectNode().put("format", "pabumo-collections").put("version", 2);
        ObjectNode collection = document.putArray("collections").addObject().put("name", collectionName);
        collection.putArray("variables");
        collection.putArray("requests").addObject().put("name", requestName).set("message", message);
        return document;
    }
    private record Reply(int code, JsonNode body) {}
}
