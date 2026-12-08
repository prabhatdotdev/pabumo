import type { CollectionVariable, MessageFields } from "./types";
import { checkCollectionVariables } from "./collection-variables";

export const COLLECTION_FILE_LIMIT = 64 * 1024 * 1024;
type TransferCollection = { name: string; variables: CollectionVariable[]; requests: { name: string; message: MessageFields & { msgType: string } }[] };
export type CollectionTransfer = { format: "pabumo-collections"; version: 2; collections: TransferCollection[] };

function object(value: unknown, keys: string[], label: string, optional: string[] = []): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || !keys.every((key) => Object.hasOwn(value, key)) || Object.keys(value).some((key) => !keys.includes(key) && !optional.includes(key))) throw new Error(`${label} has missing or unknown properties.`);
  return value as Record<string, unknown>;
}

function name(value: unknown) {
  if (typeof value !== "string" || !value.trim() || value.length > 120 || /[\x00-\x1f\x7f-\x9f]/.test(value)) throw new Error("Collection and request names must contain 1–120 characters without control characters.");
}

function scope(value: unknown, depth = 0, message = false) {
  if (depth > 16) throw new Error("A message cannot contain more than 16 nested group levels.");
  const body = object(value, message ? ["msgType", "fields", "groups"] : ["fields", "groups"], "Message");
  if (message && (typeof body.msgType !== "string" || !body.msgType)) throw new Error("Message type must be a nonempty string.");
  if (!Array.isArray(body.fields) || !Array.isArray(body.groups)) throw new Error("Message fields and groups must be arrays.");
  const tag = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2147483647;
  for (const value of body.fields) {
    const field = object(value, ["tag", "value"], "Field", ["template"]);
    if (!tag(field.tag) || typeof field.value !== "string") throw new Error("Fields require a positive integer tag and a string value.");
    if (Object.hasOwn(field, "template") && field.template !== true) throw new Error("Template fields require template: true; literal fields omit it.");
  }
  for (const value of body.groups) {
    const group = object(value, ["tag", "entries"], "Group");
    if (!tag(group.tag) || !Array.isArray(group.entries)) throw new Error("Groups require a positive integer tag and an entries array.");
    for (const entry of group.entries) scope(entry, depth + 1);
  }
}

export function checkCollectionTransfer(value: unknown): CollectionTransfer {
  const document = object(value, ["format", "version", "collections"], "Collection file");
  if (document.format !== "pabumo-collections" || document.version !== 2) throw new Error("Choose a Pabumo collections file with format pabumo-collections and version 2.");
  if (!Array.isArray(document.collections) || document.collections.length > 100) throw new Error("The collection file must contain an array of at most 100 collections.");
  let requests = 0;
  for (const value of document.collections) {
    const collection = object(value, ["name", "variables", "requests"], "Collection");
    name(collection.name);
    checkCollectionVariables(collection.variables);
    if (!Array.isArray(collection.requests)) throw new Error("Collection requests must be an array.");
    requests += collection.requests.length;
    if (requests > 1000) throw new Error("The collection file cannot contain more than 1,000 requests.");
    for (const value of collection.requests) {
      const request = object(value, ["name", "message"], "Request");
      name(request.name);
      scope(request.message, 0, true);
      if (new TextEncoder().encode(JSON.stringify(request)).length > 64 * 1024) throw new Error("Each imported request must fit within 64 KiB.");
    }
  }
  return value as CollectionTransfer;
}

export async function readCollectionTransfer(file: Pick<File, "size" | "text">): Promise<CollectionTransfer> {
  if (file.size > COLLECTION_FILE_LIMIT) throw new Error("Choose a JSON file no larger than 64 MiB.");
  let value: unknown;
  try { value = JSON.parse(await file.text()); }
  catch { throw new Error("The selected file could not be read as JSON."); }
  return checkCollectionTransfer(value);
}

export async function downloadCollectionTransfer(collectionId?: string) {
  const response = await fetch(`/api/collections/${collectionId ? `${encodeURIComponent(collectionId)}/` : ""}export`, { cache: "no-store" });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || "The collection export failed.");
  const url = URL.createObjectURL(new Blob([JSON.stringify(body)], { type: "application/json" }));
  const link = window.document.createElement("a");
  try {
    link.href = url;
    link.download = collectionId ? "pabumo-collection.json" : "pabumo-collections.json";
    window.document.body.append(link);
    link.click();
  } finally {
    link.remove();
    URL.revokeObjectURL(url);
  }
}
