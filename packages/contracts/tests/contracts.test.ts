import { Ajv2020 } from "ajv/dist/2020.js";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const schema = JSON.parse(
  readFileSync(path.join(packageRoot, "schemas", "contracts.schema.json"), "utf8"),
);

const ajv = new Ajv2020({ allErrors: true, strict: true });
ajv.addFormat("uuid", /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
ajv.addFormat("date-time", (value) => !Number.isNaN(Date.parse(value)));
ajv.addFormat("uri", (value) => {
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
});
ajv.addSchema(schema);

function readExample(name: string) {
  return JSON.parse(readFileSync(path.join(packageRoot, "examples", name), "utf8"));
}

function validateDefinition(definition: string, value: unknown) {
  const validate = ajv.getSchema(`${schema.$id}#/$defs/${definition}`);
  expect(validate, `missing schema ${definition}`).toBeTypeOf("function");
  return validate?.(value) ?? false;
}

describe("JSON contract examples", () => {
  it("accepts optional device rule provenance while rejecting invalid ids", () => {
    const device = readExample("drawing-result.json").devices[0];
    expect(validateDefinition("Device", device)).toBe(true);
    for (const ruleId of [null, "rule-1"]) expect(validateDefinition("Device", { ...device, ruleId })).toBe(true);
    for (const ruleId of ["", 12, {}]) expect(validateDefinition("Device", { ...device, ruleId })).toBe(false);
  });
  it("accepts facp (ПКП) as a valid device type in device and rule contracts (BIM-239)", () => {
    const device = readExample("drawing-result.json").devices[0];
    expect(validateDefinition("Device", { ...device, type: "facp", layer: "SYS_FIRE_FACP", ruleId: null })).toBe(true);
    expect(
      validateDefinition("DeviceCreateRequest", {
        type: "facp",
        position: { x: 1200, y: 800 },
        roomId: null,
      }),
    ).toBe(true);
    expect(
      validateDefinition("DeviceUpdateRequest", {
        type: "facp",
        position: { x: 1500, y: 900 },
      }),
    ).toBe(true);
  });

  it("supports room results before placement with a separate expiring source link", () => {
    const result = readExample("drawing-result.json");
    result.drawing.status = "processing";
    result.devices = [];
    result.downloadUrl = null;
    result.downloadUrlExpiresAt = null;
    result.sourceDownloadUrl = "https://example.invalid/source.dxf";
    result.sourceDownloadUrlExpiresAt = "2099-01-01T00:00:00Z";
    expect(validateDefinition("DrawingResult", result)).toBe(true);
    delete result.sourceDownloadUrlExpiresAt;
    expect(validateDefinition("DrawingResult", result)).toBe(false);
  });
  it.each([
    ["create-drawing-request.json", "CreateDrawingRequest"],
    ["create-drawing-response.json", "CreateDrawingResponse"],
    ["drawing-result.json", "DrawingResult"],
    ["processing-job.json", "ProcessingJob"],
  ])("validates %s", (fileName, definition) => {
    expect(validateDefinition(definition, readExample(fileName))).toBe(true);
  });

  it("rejects from_file as resolved drawing units", () => {
    const response = readExample("create-drawing-response.json");
    response.drawing.resolvedUnits = "from_file";

    expect(validateDefinition("CreateDrawingResponse", response)).toBe(false);
  });

  it("rejects an internal result storage path in the public drawing", () => {
    const result = readExample("drawing-result.json");
    result.drawing.resultStoragePath = "private/result.dxf";

    expect(validateDefinition("DrawingResult", result)).toBe(false);
  });

  it("rejects a polygon that repeats its first point", () => {
    const result = readExample("drawing-result.json");
    result.rooms[0].polygon.push(result.rooms[0].polygon[0]);

    expect(validateDefinition("DrawingResult", result)).toBe(false);
  });

  it("validates Finding contract shape and rejects invalid severities", () => {
    const validFinding = {
      id: "finding-01",
      drawingId: "2dcbe698-7658-40c7-90f1-372e669b1277",
      roomId: "room-01",
      deviceId: null,
      ruleId: "rule-01",
      severity: "critical",
      message: "Площа на один сповіщувач перевищує допустиму норму",
      document: "ДСТУ EN 54-14:2021",
      clause: "6.5.2, таблиця A.1",
      ruleStatus: "verified",
    };
    expect(validateDefinition("Finding", validFinding)).toBe(true);
    expect(
      validateDefinition("Finding", {
        ...validFinding,
        severity: "rule_conflict",
        conflictDetails: { rules: [] },
      }),
    ).toBe(true);
    expect(
      validateDefinition("Finding", { ...validFinding, severity: "unknown_level" }),
    ).toBe(false);
  });
});

const normsSchema = JSON.parse(
  readFileSync(path.join(packageRoot, "schemas", "norms.schema.json"), "utf8"),
);
const normsAjv = new Ajv2020({ allErrors: true, strict: true });
normsAjv.addFormat("date-time", (value) => !Number.isNaN(Date.parse(value)));
normsAjv.addFormat("uri", (value) => {
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
});
normsAjv.addSchema(normsSchema);

function validateNormsDefinition(definition: string, value: unknown) {
  const validate = normsAjv.getSchema(`${normsSchema.$id}#/$defs/${definition}`);
  expect(validate, `missing schema ${definition}`).toBeTypeOf("function");
  return validate?.(value) ?? false;
}

describe("Norms JSON schema examples (BIM-163)", () => {
  it.each([
    ["norm-lookup-request.json", "NormLookupRequest"],
    ["norm-lookup-result.json", "NormLookupResult"],
    ["norm-lookup-unverified-result.json", "NormLookupResult"],
  ])("validates %s against norms.schema.json", (fileName, definition) => {
    expect(validateNormsDefinition(definition, readExample(fileName))).toBe(true);
  });

  it("rejects unverified result if status is invalid", () => {
    const result = readExample("norm-lookup-unverified-result.json");
    result.status = "invalid_status";
    expect(validateNormsDefinition("NormLookupResult", result)).toBe(false);
  });
});
