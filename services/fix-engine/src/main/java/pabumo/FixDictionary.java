package pabumo;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.w3c.dom.Element;
import org.w3c.dom.Node;
import quickfix.*;
import quickfix.field.converter.UtcTimestampConverter;

import javax.xml.parsers.DocumentBuilderFactory;
import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.math.BigDecimal;
import java.time.Instant;
import java.time.DateTimeException;
import java.time.LocalDate;
import java.time.LocalTime;
import java.time.YearMonth;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.*;

/** The bundled schema supplies both the browser catalog and outgoing message validation. */
final class FixDictionary {
    private static final ObjectMapper JSON = new ObjectMapper();
    static final Set<Integer> SENSITIVE_TAGS = Set.of(554, 925, 96, 91, 89, 213);
    private static final Set<String> DECIMAL_TYPES = Set.of("FLOAT", "PRICE", "PRICEOFFSET", "QTY", "AMT", "PERCENTAGE");
    private static final Set<String> INTEGER_TYPES = Set.of("INT", "SEQNUM", "NUMINGROUP", "LENGTH", "DAYOFMONTH");
    static final Map<Integer, Integer> DATA_LENGTHS = Map.ofEntries(
        Map.entry(90, 91), Map.entry(93, 89), Map.entry(95, 96), Map.entry(212, 213),
        Map.entry(348, 349), Map.entry(350, 351), Map.entry(352, 353), Map.entry(354, 355),
        Map.entry(356, 357), Map.entry(358, 359), Map.entry(360, 361), Map.entry(362, 363),
        Map.entry(364, 365), Map.entry(445, 446), Map.entry(618, 619), Map.entry(621, 622));
    static final FixDictionary INSTANCE = new FixDictionary();
    private final Map<Integer, Field> fields = new LinkedHashMap<>();
    private final Map<String, Integer> tags = new HashMap<>();
    private final Map<String, List<Member>> components = new LinkedHashMap<>();
    private final Map<String, List<Member>> messages = new LinkedHashMap<>();
    private final Set<Integer> sessionTags = new HashSet<>();
    private final Set<Integer> standaloneCounts = new HashSet<>();
    private final DataDictionary dictionary;
    private final ObjectNode catalog;

    record Prepared(Message message, ObjectNode body) { }
    record Scope(int groupTag, int entryIndex) { }
    static final class ValidationFailure extends IllegalArgumentException {
        final List<Scope> scope;
        final Integer tag;
        ValidationFailure(String message, List<Scope> scope, Integer tag) { super(message); this.scope = scope; this.tag = tag; }
        ValidationFailure at(List<Scope> scope, Integer tag) {
            return new ValidationFailure(getMessage(), this.scope == null ? scope : this.scope, this.tag == null ? tag : this.tag);
        }
        ObjectNode issue() {
            ObjectNode result = JSON.createObjectNode().put("message", getMessage());
            if (scope != null) {
                ArrayNode path = result.putArray("scope");
                scope.forEach(step -> path.addObject().put("groupTag", step.groupTag).put("entryIndex", step.entryIndex));
            }
            if (tag != null) result.put("tag", tag);
            return result;
        }
    }
    private record Field(int tag, String name, String type, Set<String> values) { }
    private record Member(String kind, int tag, String name, boolean required, int delimiter, List<Member> members) { }
    private static final class Budget { int fields; int entries; }

    private FixDictionary() {
        try (InputStream input = FixDictionary.class.getClassLoader().getResourceAsStream("FIX44.xml")) {
            if (input == null) throw new IllegalStateException("Bundled FIX44.xml is missing");
            byte[] source = input.readAllBytes();
            dictionary = new DataDictionary(new ByteArrayInputStream(source));
            DocumentBuilderFactory factory = DocumentBuilderFactory.newInstance();
            factory.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true);
            Element root = factory.newDocumentBuilder().parse(new ByteArrayInputStream(source)).getDocumentElement();
            ObjectNode fieldCatalog = JSON.createObjectNode();
            for (Element element : children(child(root, "fields"))) {
                int tag = Integer.parseInt(element.getAttribute("number"));
                String name = element.getAttribute("name"), type = element.getAttribute("type");
                Set<String> values = new LinkedHashSet<>();
                ObjectNode field = fieldCatalog.putObject(Integer.toString(tag)).put("tag", tag).put("name", name).put("type", type);
                ArrayNode enumValues = field.putArray("values");
                for (Element value : children(element)) {
                    values.add(value.getAttribute("enum"));
                    enumValues.add(JSON.createObjectNode().put("value", value.getAttribute("enum")).put("description", value.getAttribute("description")));
                }
                fields.put(tag, new Field(tag, name, type, values));
                tags.put(name, tag);
            }
            Map<String, Element> componentElements = new LinkedHashMap<>();
            for (Element element : children(child(root, "components"))) componentElements.put(element.getAttribute("name"), element);
            for (var entry : componentElements.entrySet()) components.put(entry.getKey(), parseMembers(entry.getValue(), componentElements));
            collectSessionTags(parseMembers(child(root, "header"), componentElements));
            collectSessionTags(parseMembers(child(root, "trailer"), componentElements));
            catalog = JSON.createObjectNode().put("version", "FIX.4.4");
            catalog.set("fields", fieldCatalog);
            ObjectNode componentCatalog = catalog.putObject("components");
            components.forEach((name, members) -> componentCatalog.set(name, metadata(members)));
            ArrayNode messageCatalog = catalog.putArray("messages");
            for (Element element : children(child(root, "messages"))) {
                if (!element.getAttribute("msgcat").equals("app")) continue;
                String msgType = element.getAttribute("msgtype");
                List<Member> members = parseMembers(element, componentElements);
                messages.put(msgType, members);
                ObjectNode message = JSON.createObjectNode().put("msgType", msgType).put("name", element.getAttribute("name"));
                message.set("members", metadata(members));
                messageCatalog.add(message);
            }
            fieldCatalog.fields().forEachRemaining(entry -> {
                Field field = fields.get(Integer.parseInt(entry.getKey()));
                ((ObjectNode) entry.getValue()).put("editable", editable(field)).put("sensitive", SENSITIVE_TAGS.contains(field.tag));
            });
        } catch (Exception e) { throw new ExceptionInInitializerError(e); }
    }

    ObjectNode catalog() { return catalog; }
    String fieldName(int tag) { Field field = fields.get(tag); return field == null ? "Tag " + tag : field.name; }

    Prepared prepare(ObjectNode input) {
        return normalize(input, false, false);
    }
    ObjectNode draft(ObjectNode input) {
        normalize(input, true, true);
        ObjectNode result = JSON.createObjectNode().put("msgType", input.path("msgType").asText());
        copyDraftScope(input, result);
        clearSecrets(result);
        return result;
    }
    private static void copyDraftScope(JsonNode source, ObjectNode result) {
        result.set("fields", array(source.get("fields"), "fields").deepCopy());
        ArrayNode groups = result.putArray("groups");
        for (JsonNode sourceGroup : array(source.get("groups"), "groups")) {
            ObjectNode group = JSON.createObjectNode().put("tag", sourceGroup.path("tag").asInt());
            ArrayNode entries = group.putArray("entries");
            for (JsonNode sourceEntry : array(sourceGroup.get("entries"), "entries")) {
                ObjectNode entry = JSON.createObjectNode();
                copyDraftScope(sourceEntry, entry);
                entries.add(entry);
            }
            groups.add(group);
        }
    }
    private static void clearSecrets(ObjectNode scope) {
        for (JsonNode row : scope.path("fields")) if (SENSITIVE_TAGS.contains(row.path("tag").asInt())) ((ObjectNode) row).put("value", "");
        for (JsonNode group : scope.path("groups")) for (JsonNode entry : group.path("entries")) clearSecrets((ObjectNode) entry);
    }
    private Prepared normalize(ObjectNode input, boolean draft, boolean templates) {
        only(input, Set.of("msgType", "fields", "groups"), "message");
        if (!input.path("msgType").isTextual()) throw invalid("msgType must be a string");
        String msgType = input.get("msgType").asText();
        List<Member> members = messages.get(msgType);
        if (members == null) throw invalid("Choose a defined FIX 4.4 application message type");
        ArrayNode rows = array(input.get("fields"), "fields").deepCopy();
        if (!draft && msgType.equals("R")) autoField(rows, 131, "QR-" + UUID.randomUUID());
        if (!draft && msgType.equals("K")) autoField(rows, 60, DateTimeFormatter.ofPattern("yyyyMMdd-HH:mm:ss.SSS").withZone(ZoneOffset.UTC).format(Instant.now()));
        Message message = new quickfix.fix44.MessageFactory().create("FIX.4.4", msgType);
        ObjectNode normalized = JSON.createObjectNode().put("msgType", msgType);
        populate(message, members, rows, array(input.get("groups"), "groups"), dictionary, msgType, "message", normalized, new Budget(), List.of(), draft, templates);
        if (draft) return new Prepared(message, normalized);
        try { dictionary.validate(message, true, new ValidationSettings()); }
        catch (FieldNotFound e) { throw invalid("Missing field " + e.field + " (" + fieldName(e.field) + ")").at(null, e.field); }
        catch (IncorrectTagValue e) { throw invalid("Invalid value for tag " + e.getField() + " (" + fieldName(e.getField()) + ")").at(null, e.getField()); }
        catch (IncorrectDataFormat e) { throw invalid("Invalid format for tag " + e.getField() + " (" + fieldName(e.getField()) + ")").at(null, e.getField()); }
        catch (FieldException e) { throw invalid("Invalid message field " + e.getField() + " (" + fieldName(e.getField()) + ")").at(null, e.getField()); }
        return new Prepared(message, normalized);
    }

    ObjectNode redacted(ObjectNode body) {
        ObjectNode safe = body.deepCopy();
        redact(safe);
        return safe;
    }

    private void redact(ObjectNode scope) {
        for (JsonNode row : scope.path("fields")) if (SENSITIVE_TAGS.contains(row.path("tag").asInt())) ((ObjectNode) row).put("value", "[REDACTED]");
        for (JsonNode group : scope.path("groups")) for (JsonNode entry : group.path("entries")) redact((ObjectNode) entry);
    }

    private void populate(FieldMap target, List<Member> members, ArrayNode fieldRows, ArrayNode groupRows, DataDictionary context, String msgType, String path, ObjectNode output, Budget budget, List<Scope> scope, boolean draft, boolean templates) {
        if (scope.size() > 16) throw invalid("Groups exceed the maximum nesting depth").at(scope, null);
        Map<Integer, Member> allowed = new LinkedHashMap<>();
        flatten(members, allowed);
        Map<Integer, String> values = new HashMap<>();
        Set<Integer> submittedTags = new HashSet<>();
        for (JsonNode row : fieldRows) {
            Integer locationTag = row.path("tag").isIntegralNumber() && row.path("tag").canConvertToInt() && row.path("tag").asInt() > 0 ? row.path("tag").asInt() : null;
            try {
                if (!row.isObject()) throw invalid(path + ": field must be an object");
                only((ObjectNode) row, templates ? Set.of("tag", "value", "template") : Set.of("tag", "value"), path);
                int tag = tag(row, path);
                Member member = allowed.get(tag);
                Field field = fields.get(tag);
                if (member == null || !member.kind.equals("field") || field == null || !editable(field)) throw invalid(path + ": tag " + tag + " is not an editable field here");
                boolean template = row.has("template");
                if (template && (!row.get("template").isBoolean() || !row.get("template").asBoolean() || SENSITIVE_TAGS.contains(tag))) throw invalid(path + ": tag " + tag + " does not allow this template flag");
                if (!row.path("value").isTextual()) throw invalid(path + ": tag " + tag + " value must be a string");
                if (!submittedTags.add(tag)) throw invalid(path + ": duplicate tag " + tag);
                if (++budget.fields > 1000) throw invalid("Message exceeds 1000 fields");
                String value = row.get("value").asText();
                if (value.isEmpty() && !draft) continue;
                if (!value.isEmpty()) validateValue(field, value, path, draft, template);
                values.put(tag, value);
            } catch (ValidationFailure failure) { throw failure.at(scope, locationTag); }
        }
        Map<Integer, ArrayNode> groups = new HashMap<>();
        for (JsonNode row : groupRows) {
            Integer locationTag = row.path("tag").isIntegralNumber() && row.path("tag").canConvertToInt() && row.path("tag").asInt() > 0 ? row.path("tag").asInt() : null;
            try {
                if (!row.isObject()) throw invalid(path + ": group must be an object");
                only((ObjectNode) row, Set.of("tag", "entries"), path);
                int tag = tag(row, path);
                Member member = allowed.get(tag);
                if (member == null || !member.kind.equals("group")) throw invalid(path + ": tag " + tag + " is not a group here");
                ArrayNode entries = array(row.get("entries"), path + ": group " + tag + " entries");
                if ((!draft && entries.isEmpty()) || entries.size() > 100) throw invalid(path + ": group " + tag + " exceeds its allowed entry count");
                if (groups.putIfAbsent(tag, entries) != null) throw invalid(path + ": duplicate group " + tag);
                budget.entries += entries.size();
                if (budget.entries > 1000) throw invalid("Message exceeds 1000 group entries");
            } catch (ValidationFailure failure) { throw failure.at(scope, locationTag); }
        }
        if (!draft) required(members, values, groups, path, scope);
        ArrayNode normalizedFields = output.putArray("fields"), normalizedGroups = output.putArray("groups");
        for (Member member : allowed.values()) {
            if (member.kind.equals("field") && values.containsKey(member.tag)) {
                String value = values.get(member.tag);
                target.setString(member.tag, value);
                normalizedFields.add(JSON.createObjectNode().put("tag", member.tag).put("value", value));
            } else if (member.kind.equals("group") && groups.containsKey(member.tag)) {
                DataDictionary.GroupInfo info = context.getGroup(msgType, member.tag);
                if (info == null) throw invalid(path + ": unknown dictionary group " + member.tag);
                DataDictionary groupDictionary = info.getDataDictionary();
                ObjectNode normalizedGroup = JSON.createObjectNode().put("tag", member.tag);
                ArrayNode normalizedEntries = normalizedGroup.putArray("entries");
                int index = 0;
                for (JsonNode entry : groups.get(member.tag)) {
                    List<Scope> entryScope = new ArrayList<>(scope);
                    entryScope.add(new Scope(member.tag, index));
                    String entryPath = path + "/" + member.tag + "[" + (++index) + "]";
                    try {
                        if (!entry.isObject()) throw invalid(entryPath + ": entry must be an object");
                        only((ObjectNode) entry, Set.of("fields", "groups"), entryPath);
                        Group group = new Group(member.tag, info.getDelimiterField(), groupDictionary.getOrderedFields());
                        ObjectNode normalizedEntry = JSON.createObjectNode();
                        populate(group, member.members, array(entry.get("fields"), entryPath + " fields"), array(entry.get("groups"), entryPath + " groups"), groupDictionary, msgType, entryPath, normalizedEntry, budget, entryScope, draft, templates);
                        if (!draft && !group.isSetField(info.getDelimiterField())) throw invalid(entryPath + ": missing delimiter tag " + info.getDelimiterField()).at(entryScope, info.getDelimiterField());
                        target.addGroup(group);
                        normalizedEntries.add(normalizedEntry);
                    } catch (ValidationFailure failure) { throw failure.at(entryScope, null); }
                }
                normalizedGroups.add(normalizedGroup);
            }
        }
    }

    private void required(List<Member> members, Map<Integer, String> values, Map<Integer, ArrayNode> groups, String path, List<Scope> scope) {
        for (Member member : members) {
            if (member.kind.equals("component")) {
                List<Member> children = components.get(member.name);
                if (member.required || present(children, values, groups)) required(children, values, groups, path + "/" + member.name, scope);
            } else if (member.required && !(member.kind.equals("field") ? values.containsKey(member.tag) : groups.containsKey(member.tag))) {
                throw invalid(path + ": missing required tag " + member.tag + " (" + fieldName(member.tag) + ")").at(scope, member.tag);
            }
        }
    }
    private boolean present(List<Member> members, Map<Integer, String> values, Map<Integer, ArrayNode> groups) {
        for (Member member : members) {
            if (member.kind.equals("component") ? present(components.get(member.name), values, groups) : values.containsKey(member.tag) || groups.containsKey(member.tag)) return true;
        }
        return false;
    }
    private void flatten(List<Member> members, Map<Integer, Member> result) {
        for (Member member : members) {
            if (member.kind.equals("component")) flatten(components.get(member.name), result);
            else result.put(member.tag, member);
        }
    }

    private boolean editable(Field field) { return !sessionTags.contains(field.tag) && !field.type.equals("DATA") && (!field.type.equals("NUMINGROUP") || standaloneCounts.contains(field.tag)) && !DATA_LENGTHS.containsKey(field.tag); }
    private static void validateValue(Field field, String value, String path, boolean draft, boolean template) {
        if (value.isEmpty() || value.length() > 4096 || value.chars().anyMatch(c -> c < 32 || c > 126)) throw invalid(path + ": tag " + field.tag + " requires 1 to 4096 printable ASCII characters");
        if (template) return;
        if (DECIMAL_TYPES.contains(field.type) && value.length() > 64) throw invalid(path + ": tag " + field.tag + " exceeds 64 decimal characters");
        if (!field.values.isEmpty()) {
            String[] values = field.type.startsWith("MULTIPLE") ? value.split(" ", -1) : new String[]{value};
            for (String candidate : values) if (!field.values.contains(candidate)) throw invalid(path + ": tag " + field.tag + " has an undefined dictionary value");
        }
        if (draft) return;
        if ((field.type.equals("CHAR") && value.length() != 1)
                || (field.type.equals("BOOLEAN") && !value.equals("Y") && !value.equals("N")))
            throw invalid("Invalid format for tag " + field.tag + " (" + field.name + ")");
        if (DECIMAL_TYPES.contains(field.type)) {
            if (value.length() > 64 || !value.matches("-?[0-9]+(?:\\.[0-9]+)?")) throw invalid(path + ": tag " + field.tag + " must be a finite plain decimal string");
            new BigDecimal(value);
        }
        if (INTEGER_TYPES.contains(field.type) && !value.matches("-?[0-9]+")) throw invalid(path + ": tag " + field.tag + " must be an integer string");
        if (field.type.equals("INT")) {
            try { Integer.parseInt(value); }
            catch (NumberFormatException e) { throw invalid("Invalid format for tag " + field.tag + " (" + field.name + ")"); }
        }
        try {
            switch (field.type) {
                case "SEQNUM" -> { if (Integer.parseInt(value) < 1) throw new IllegalArgumentException(); }
                case "LENGTH", "NUMINGROUP" -> { if (Integer.parseInt(value) < 0) throw new IllegalArgumentException(); }
                case "DAYOFMONTH" -> { int day = Integer.parseInt(value); if (day < 1 || day > 31) throw new IllegalArgumentException(); }
                case "CURRENCY" -> { if (!value.matches("[A-Z]{3}")) throw new IllegalArgumentException(); }
                case "COUNTRY" -> { if (!value.matches("[A-Z]{2}")) throw new IllegalArgumentException(); }
                case "EXCHANGE" -> { if (!value.matches("[A-Z0-9]{4}")) throw new IllegalArgumentException(); }
                case "LOCALMKTDATE", "UTCDATEONLY" -> strictDate(value);
                case "MONTHYEAR" -> {
                    if (!value.matches("[0-9]{6}(?:[0-9]{2}|w[1-5])?")) throw new IllegalArgumentException();
                    YearMonth.of(Integer.parseInt(value.substring(0, 4)), Integer.parseInt(value.substring(4, 6)));
                    if (value.length() == 8 && value.charAt(6) != 'w') strictDate(value);
                }
                // QFJ's legacy Date converters normalize impossible days and times.
                case "UTCTIMESTAMP" -> {
                    UtcTimestampConverter.convertToLocalDateTime(value);
                    if (value.substring(15, 17).equals("60") && !value.substring(9, 14).equals("23:59")) throw new IllegalArgumentException();
                }
                case "UTCTIMEONLY" -> {
                    if (!value.matches("[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\\.(?:[0-9]{3}|[0-9]{6}|[0-9]{9}|[0-9]{12}))?")) throw new IllegalArgumentException();
                    int hour = Integer.parseInt(value.substring(0, 2)), minute = Integer.parseInt(value.substring(3, 5)), second = Integer.parseInt(value.substring(6, 8));
                    if (second == 60 && hour == 23 && minute == 59) second = 59;
                    LocalTime.of(hour, minute, second);
                }
                default -> { }
            }
        } catch (IllegalArgumentException | DateTimeException | FieldConvertError e) {
            throw invalid(path + ": invalid " + field.type + " format for tag " + field.tag);
        }
    }
    private static void strictDate(String value) {
        if (!value.matches("[0-9]{8}")) throw new IllegalArgumentException();
        LocalDate.of(Integer.parseInt(value.substring(0, 4)), Integer.parseInt(value.substring(4, 6)), Integer.parseInt(value.substring(6, 8)));
    }
    private static void autoField(ArrayNode fields, int tag, String fallback) {
        ObjectNode found = null;
        for (JsonNode row : fields) {
            if (row.isObject() && row.path("tag").isIntegralNumber() && row.path("tag").asInt() == tag) {
                if (found != null) throw invalid("Duplicate tag " + tag).at(List.of(), tag);
                found = (ObjectNode) row;
            }
        }
        if (found == null) fields.add(JSON.createObjectNode().put("tag", tag).put("value", fallback));
        else if (found.path("value").isTextual() && found.path("value").asText().isEmpty()) found.put("value", fallback);
    }
    private static int tag(JsonNode row, String path) {
        JsonNode tag = row.get("tag");
        if (tag == null || !tag.isIntegralNumber() || !tag.canConvertToInt() || tag.asInt() <= 0) throw invalid(path + ": tag must be a positive integer");
        return tag.asInt();
    }
    private static ArrayNode array(JsonNode node, String name) {
        if (node == null) return JSON.createArrayNode();
        if (!node.isArray()) throw invalid(name + " must be an array");
        return (ArrayNode) node;
    }
    private static void only(ObjectNode node, Set<String> keys, String path) {
        node.fieldNames().forEachRemaining(key -> { if (!keys.contains(key)) throw invalid(path + ": unknown property " + key); });
    }
    private static ValidationFailure invalid(String message) { return new ValidationFailure(message, null, null); }

    private List<Member> parseMembers(Element parent, Map<String, Element> componentElements) {
        List<Member> result = new ArrayList<>();
        for (Element element : children(parent)) {
            String kind = element.getTagName(), name = element.getAttribute("name");
            boolean required = element.getAttribute("required").equals("Y");
            if (kind.equals("component")) result.add(new Member(kind, 0, name, required, 0, List.of()));
            else {
                int tag = tags.get(name);
                if (kind.equals("field") && fields.get(tag).type.equals("NUMINGROUP")) standaloneCounts.add(tag);
                List<Member> members = kind.equals("group") ? parseMembers(element, componentElements) : List.of();
                int delimiter = kind.equals("group") ? firstTag(element, componentElements) : 0;
                result.add(new Member(kind, tag, name, required, delimiter, members));
            }
        }
        return List.copyOf(result);
    }
    private int firstTag(Element parent, Map<String, Element> componentElements) {
        Element first = children(parent).getFirst();
        return first.getTagName().equals("component") ? firstTag(componentElements.get(first.getAttribute("name")), componentElements) : tags.get(first.getAttribute("name"));
    }
    private void collectSessionTags(List<Member> members) {
        for (Member member : members) {
            if (member.kind.equals("component")) collectSessionTags(components.get(member.name));
            else { sessionTags.add(member.tag); collectSessionTags(member.members); }
        }
    }
    private static ArrayNode metadata(List<Member> members) {
        ArrayNode result = JSON.createArrayNode();
        for (Member member : members) {
            ObjectNode node = JSON.createObjectNode().put("kind", member.kind).put("required", member.required);
            if (member.kind.equals("component")) node.put("name", member.name);
            else node.put("tag", member.tag);
            if (member.kind.equals("group")) { node.put("delimiterTag", member.delimiter); node.set("members", metadata(member.members)); }
            result.add(node);
        }
        return result;
    }
    private static Element child(Element parent, String name) { return children(parent).stream().filter(element -> element.getTagName().equals(name)).findFirst().orElseThrow(); }
    private static List<Element> children(Element parent) {
        List<Element> result = new ArrayList<>();
        for (Node child = parent.getFirstChild(); child != null; child = child.getNextSibling()) if (child instanceof Element element) result.add(element);
        return result;
    }
}
