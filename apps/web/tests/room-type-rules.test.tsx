// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DrawingResult } from "@bim/contracts";
import type { Rule } from "@/lib/api/rules";
import { adaptRule, fetchRules } from "@/lib/api/rules";
import { DEFAULT_ROOM_TYPES } from "@/lib/rooms/room-types-api";
import {
  ALL_ROOM_TYPES_FILTER,
  HEIGHT_UNVERIFIED_TEXT,
  NOT_PROVIDED_ROOM_TYPE_EXPLANATION,
  NOT_PROVIDED_ROOM_TYPE_GROUP,
  NOT_PROVIDED_ROOM_TYPE_LABEL,
  PRELIMINARY_ZONE_SELECTION_TEXT,
  UNIVERSAL_ROOM_TYPE_FILTER,
  UNIVERSAL_ROOM_TYPE_LABEL,
  evaluateRuleHeight,
  filterRulesByRoomType,
  formatRuleRoomTypeScope,
  groupRulesByRoomType,
  matchesRuleHeight,
  normalizeRoomTypeCode,
  resolveRuleRoomTypeScope,
  resolveRulesForRoom,
  resolveRulesForZonedRoom,
} from "@/lib/rules/room-type-rules";
import { parsePlacementReport, type DrawingResultView } from "@/lib/drawing/drawing-api";
import { planFeaturesApi } from "@/lib/drawing/plan-features-api";
import { RoomsTable } from "@/components/rooms/rooms-table";
import { RoomEditForm } from "@/components/rooms/room-edit-form";
import { RulesTable } from "@/components/rules/rules-table";
import { DrawingDetail } from "@/components/drawing/drawing-detail";
import { formatBlockingActions, getRoomBlockingReasons, type Room, type RoomWithZones } from "@/types/rooms";

vi.mock("@/lib/api/rules", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api/rules")>();
  return { ...original, fetchRules: vi.fn() };
});
vi.mock("@/lib/drawing/plan-features-api", () => ({
  planFeaturesApi: {
    zones: vi.fn(async () => []),
    exits: vi.fn(async () => []),
    createZone: vi.fn(),
    updateZone: vi.fn(),
    deleteZone: vi.fn(),
    createExit: vi.fn(),
    deleteExit: vi.fn(),
  },
}));
vi.mock("@/lib/drawing/findings", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/drawing/findings")>();
  return { ...original, fetchFindings: vi.fn(async () => []) };
});

const SAMPLE_RULES: Rule[] = [
  {
    id: "r-smoke-35",
    rule: "Крок сітки димових сповіщувачів (висота до 3,5 м)",
    value: "9 м",
    room_type: null,
    room_height_min: null,
    room_height_max: 3.5,
    document: "ДСТУ EN 54-14:2021",
    clause: "6.5.2",
    link: "https://uas.gov.ua/dbn",
    status: "verified",
    checked_at: "2026-11-20T10:00:00Z",
  },
  {
    id: "r-kitchen-35",
    rule: "Крок сітки теплових сповіщувачів у кухнях (до 3,5 м)",
    value: "5 м",
    room_type: "kitchen",
    room_height_min: null,
    room_height_max: 3.5,
    document: "ДБН В.2.5-56:2014",
    clause: "Додаток Б, табл. Б.2",
    link: "https://uas.gov.ua/dbn",
    status: "needs_verification",
    checked_at: "2026-12-04T10:00:00Z",
  },
  {
    id: "r-kitchen-60",
    rule: "Крок сітки теплових сповіщувачів у кухнях (3,5–6,0 м)",
    value: "4,5 м",
    room_type: "kitchen",
    room_height_min: 3.5,
    room_height_max: 6.0,
    document: "ДБН В.2.5-56:2014",
    clause: "Додаток Б, табл. Б.2",
    link: null,
    status: "needs_review",
    checked_at: null,
  },
  {
    id: "r-sleeping-sounder",
    rule: "Вимоги до оповіщувачів у спальних приміщеннях",
    value: "75 дБА",
    room_type: "sleeping_room",
    room_height_min: null,
    room_height_max: null,
    document: "ДСТУ EN 54-14:2021",
    clause: "6.7.2",
    link: null,
    status: "verified",
    checked_at: "2026-11-20T10:00:00Z",
  },
  {
    id: "r-corridor-label",
    rule: "Ширина шляхів евакуації",
    value: "1,2 м",
    room_type: "коридор",
    room_height_min: null,
    room_height_max: null,
    document: "ДБН В.2.2-40:2018",
    clause: "5.1",
    link: null,
    status: "verified",
    checked_at: "2026-11-20T10:00:00Z",
  },
];

function renderWithClient(ui: React.ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("room-type-rules resolution, filtering & grouping helpers (BIM-248)", () => {
  it("returns insufficient_data when room type is missing, empty, or unknown", () => {
    for (const missing of [null, undefined, "", "   ", "unknown"]) {
      const res = resolveRulesForRoom(SAMPLE_RULES, missing, 3.0, DEFAULT_ROOM_TYPES);
      expect(res.status).toBe("insufficient_data");
      expect(res.applicableRules).toEqual([]);
    }
  });

  it("prioritizes type-specific rules before general rules and respects room height bounds", () => {
    const kitchenLow = resolveRulesForRoom(SAMPLE_RULES, "kitchen", 3.0, DEFAULT_ROOM_TYPES);
    expect(kitchenLow.status).toBe("resolved");
    if (kitchenLow.status === "resolved") {
      expect(kitchenLow.specificRules.map((r) => r.id)).toEqual(["r-kitchen-35"]);
      expect(kitchenLow.generalRules.map((r) => r.id)).toEqual(["r-smoke-35"]);
      expect(kitchenLow.applicableRules.map((r) => r.id)).toEqual(["r-kitchen-35", "r-smoke-35"]);
    }

    const kitchenTall = resolveRulesForRoom(SAMPLE_RULES, "kitchen", 4.5, DEFAULT_ROOM_TYPES);
    expect(kitchenTall.status).toBe("resolved");
    if (kitchenTall.status === "resolved") {
      expect(kitchenTall.specificRules.map((r) => r.id)).toEqual(["r-kitchen-60"]);
      expect(kitchenTall.generalRules).toEqual([]);
    }

    const office = resolveRulesForRoom(SAMPLE_RULES, "office", 3.0, DEFAULT_ROOM_TYPES);
    expect(office.status).toBe("resolved");
    if (office.status === "resolved") {
      expect(office.specificRules).toEqual([]);
      expect(office.generalRules.map((r) => r.id)).toEqual(["r-smoke-35"]);
    }
  });

  it("normalizes both canonical codes and Ukrainian room type names", () => {
    expect(normalizeRoomTypeCode("kitchen", DEFAULT_ROOM_TYPES)).toBe("kitchen");
    expect(normalizeRoomTypeCode("коридор", DEFAULT_ROOM_TYPES)).toBe("corridor");
    expect(normalizeRoomTypeCode("Кухня", DEFAULT_ROOM_TYPES)).toBe("kitchen");
    expect(formatRuleRoomTypeScope(SAMPLE_RULES[0], DEFAULT_ROOM_TYPES)).toBe("Усі типи приміщень");
    expect(formatRuleRoomTypeScope(SAMPLE_RULES[1], DEFAULT_ROOM_TYPES)).toBe("Кухня");
    expect(formatRuleRoomTypeScope(SAMPLE_RULES[4], DEFAULT_ROOM_TYPES)).toBe("Коридор, шлях евакуації");
  });

  it("filters and groups rules cleanly by room type", () => {
    expect(filterRulesByRoomType(SAMPLE_RULES, ALL_ROOM_TYPES_FILTER, DEFAULT_ROOM_TYPES)).toHaveLength(5);
    expect(filterRulesByRoomType(SAMPLE_RULES, UNIVERSAL_ROOM_TYPE_FILTER, DEFAULT_ROOM_TYPES).map((r) => r.id)).toEqual([
      "r-smoke-35",
    ]);
    expect(filterRulesByRoomType(SAMPLE_RULES, "kitchen", DEFAULT_ROOM_TYPES).map((r) => r.id)).toEqual([
      "r-kitchen-35",
      "r-kitchen-60",
      "r-smoke-35",
    ]);
    expect(filterRulesByRoomType(SAMPLE_RULES, "corridor", DEFAULT_ROOM_TYPES).map((r) => r.id)).toEqual([
      "r-corridor-label",
      "r-smoke-35",
    ]);

    const groups = groupRulesByRoomType(SAMPLE_RULES, DEFAULT_ROOM_TYPES);
    expect(groups.map((g) => g.key)).toEqual([
      "corridor",
      "sleeping_room",
      "kitchen",
      UNIVERSAL_ROOM_TYPE_FILTER,
    ]);
    expect(groups[2].label).toBe("Кухня");
    expect(groups[2].rules.map((r) => r.id)).toEqual(["r-kitchen-35", "r-kitchen-60"]);
    expect(groups[3].label).toBe("Усі типи приміщень (загальні)");
  });

  it("aligns unknown-height and per-zone evaluation with backend select_rule_for_room semantics", () => {
    const ruleFrom5m: Rule = {
      id: "r-from-5m",
      rule: "Сповіщувачі для приміщень висотою від 5 м",
      value: "7 м",
      room_type: null,
      room_height_min: 5,
      room_height_max: null,
      document: "ДБН В.2.5-56:2014",
      clause: "Додаток Б",
      link: null,
      status: "verified",
      checked_at: "2026-12-04T10:00:00Z",
    };
    const unrestrictedRule: Rule = {
      id: "r-unrestricted",
      rule: "Загальна вимога без обмеження висоти",
      value: "65 дБА",
      room_type: null,
      room_height_min: null,
      room_height_max: null,
      document: "ДСТУ EN 54-14:2021",
      clause: "6.7.2",
      link: null,
      status: "verified",
      checked_at: "2026-12-04T10:00:00Z",
    };
    const heightTestRules = [ruleFrom5m, unrestrictedRule];

    // Inclusive boundary + unknown height semantics matching select_rule_for_room
    expect(evaluateRuleHeight(ruleFrom5m, 4)).toBe("excluded");
    expect(evaluateRuleHeight(ruleFrom5m, 5)).toBe("applicable");
    expect(evaluateRuleHeight(ruleFrom5m, null)).toBe("height_unverified");
    expect(matchesRuleHeight(ruleFrom5m, null)).toBe(false);
    expect(evaluateRuleHeight(unrestrictedRule, null)).toBe("applicable");
    expect(matchesRuleHeight(unrestrictedRule, null)).toBe(true);

    // Room fully divided into 3 m and 4 m zones: >= 5 m rule matches NO zone; unrestricted stays applicable
    const twoKnownZones = resolveRulesForZonedRoom(
      heightTestRules,
      "office",
      [
        { id: "z-3m", name: "Зона 3 м", height: 3 },
        { id: "z-4m", name: "Зона 4 м", height: 4 },
      ],
      DEFAULT_ROOM_TYPES,
    );
    expect(twoKnownZones.status).toBe("resolved");
    if (twoKnownZones.status === "resolved") {
      expect(twoKnownZones.applicableRules.map((r) => r.id)).toEqual(["r-unrestricted"]);
      expect(twoKnownZones.heightUnverifiedRules).toEqual([]);
    }

    // Room with 3 m, 4 m, AND a zone without height (null):
    // >= 5 m rule is NEVER applicable, only marked height_unverified for the null-height zone;
    // unrestricted rule stays applicable everywhere.
    const mixedZones = resolveRulesForZonedRoom(
      heightTestRules,
      "office",
      [
        { id: "z-3m", name: "Зона 3 м", height: 3 },
        { id: "z-4m", name: "Зона 4 м", height: 4 },
        { id: "z-null", name: "Зона без висоти", height: null },
      ],
      DEFAULT_ROOM_TYPES,
    );
    expect(mixedZones.status).toBe("resolved");
    if (mixedZones.status === "resolved") {
      expect(mixedZones.applicableRules.map((r) => r.id)).toEqual(["r-unrestricted"]);
      expect(mixedZones.heightUnverifiedRules.map((r) => r.id)).toEqual(["r-from-5m"]);
      expect(mixedZones.zones[0].resolution.applicableRules.map((r) => r.id)).toEqual(["r-unrestricted"]);
      expect(mixedZones.zones[0].resolution.heightUnverifiedRules).toEqual([]);
      expect(mixedZones.zones[1].resolution.applicableRules.map((r) => r.id)).toEqual(["r-unrestricted"]);
      expect(mixedZones.zones[1].resolution.heightUnverifiedRules).toEqual([]);
      expect(mixedZones.zones[2].resolution.applicableRules.map((r) => r.id)).toEqual(["r-unrestricted"]);
      expect(mixedZones.zones[2].resolution.heightUnverifiedRules.map((r) => r.id)).toEqual(["r-from-5m"]);
    }
  });

  it("excludes out-of-contour skipped zones from room applicability and marks unverified zone lists as preliminary (build_placement_targets alignment)", () => {
    const ruleFrom5m: Rule = {
      id: "r-from-5m",
      rule: "Сповіщувачі для висоти від 5 м",
      value: "7 м",
      room_type: null,
      room_height_min: 5,
      room_height_max: null,
      document: "ДБН В.2.5-56:2014",
      clause: "Додаток Б",
      link: null,
      status: "verified",
      checked_at: "2026-12-04T10:00:00Z",
    };
    const unrestrictedRule: Rule = {
      id: "r-unrestricted",
      rule: "Загальна вимога без обмеження висоти",
      value: "65 дБА",
      room_type: null,
      room_height_min: null,
      room_height_max: null,
      document: "ДСТУ EN 54-14:2021",
      clause: "6.7.2",
      link: null,
      status: "verified",
      checked_at: "2026-12-04T10:00:00Z",
    };
    const heightTestRules = [ruleFrom5m, unrestrictedRule];

    // Without backend geometry verification, zoned room resolution is explicitly marked preliminary
    const unverified = resolveRulesForZonedRoom(
      heightTestRules,
      "hall",
      [
        { id: "z-3m", name: "Всередині 3 м", height: 3 },
        { id: "z-6m", name: "Зовні 6 м", height: 6 },
      ],
      DEFAULT_ROOM_TYPES,
    );
    expect(unverified.status).toBe("resolved");
    expect(unverified.isPreliminary).toBe(true);

    // Backend placement report after contour edit: 3 m stays inside, 6 m is outside contour (skipped),
    // and uncovered remainder is a separate skipped target without confirmed height.
    const outsideReason = "Зона виходить за межі приміщення. Скоригуйте її контур на плані.";
    const remainderReason = "Не вся площа приміщення покрита зонами висоти";
    const parsedReport = parsePlacementReport({
      placement_status: "partial",
      skipped: [
        {
          room_id: "room-edited",
          zone_id: "z-6m",
          name: "Зала",
          zone_name: "Зовні 6 м",
          scope: "zone",
          reason: outsideReason,
        },
        {
          room_id: "room-edited",
          zone_id: null,
          name: "Зала",
          zone_name: "Решта приміщення",
          scope: "remainder",
          reason: remainderReason,
        },
      ],
    });
    expect(parsedReport.skippedTargets).toEqual([
      { roomId: "room-edited", zoneId: "z-6m", scope: "zone", reason: outsideReason },
      { roomId: "room-edited", zoneId: null, scope: "remainder", reason: remainderReason },
    ]);

    const skippedZoneReasons = new Map(
      (parsedReport.skippedTargets ?? [])
        .filter((t): t is typeof t & { zoneId: string } => Boolean(t.zoneId))
        .map((t) => [t.zoneId, t.reason]),
    );
    const remainderTarget = parsedReport.skippedTargets?.find(
      (t) => t.roomId === "room-edited" && t.scope === "remainder",
    );

    const verified = resolveRulesForZonedRoom(
      heightTestRules,
      "hall",
      [
        { id: "z-3m", name: "Всередині 3 м", height: 3 },
        { id: "z-6m", name: "Зовні 6 м", height: 6 },
      ],
      DEFAULT_ROOM_TYPES,
      {
        geometryVerifiedByBackend: true,
        skippedZoneReasons,
        uncoveredRemainderReason: remainderTarget?.reason ?? null,
      },
    );

    expect(verified.status).toBe("resolved");
    if (verified.status === "resolved") {
      expect(verified.isPreliminary).toBe(false);
      // Skipped 6 m zone MUST NOT make >= 5 m rule applicable to the room
      expect(verified.applicableRules.map((r) => r.id)).toEqual(["r-unrestricted"]);
      expect(verified.heightUnverifiedRules).toEqual([]);
      expect(verified.skippedZones).toHaveLength(1);
      expect(verified.skippedZones[0]).toMatchObject({
        zoneId: "z-6m",
        skipped: true,
        skipReason: outsideReason,
      });
      // Uncovered remainder is surfaced separately, not treated as a zone with confirmed height
      expect(verified.uncoveredRemainderReason).toBe(remainderReason);
    }
  });
});

describe("RoomsTable & RoomEditForm room-type rule visibility and mandatory type validation", () => {
  const typedAndUntypedRooms: Room[] = [
    {
      id: "r-kitchen",
      number: "101",
      name: "Кухня",
      roomType: "kitchen",
      height: 3.0,
      area: 18,
      source: "auto",
      isConfirmed: true,
    },
    {
      id: "r-office",
      number: "102",
      name: "Кабінет",
      roomType: "office",
      height: 3.0,
      area: 24,
      source: "auto",
      isConfirmed: true,
    },
    {
      id: "r-untyped",
      number: "103",
      name: "Без типу",
      roomType: null,
      height: 3.0,
      area: 16,
      source: "auto",
      isConfirmed: true,
    },
  ];

  it("displays applicable rules for typed rooms, 'недостатньо даних' without type, and blocks placement", () => {
    const onViewRulesForType = vi.fn();
    renderWithClient(
      <RoomsTable
        rooms={typedAndUntypedRooms}
        roomTypes={DEFAULT_ROOM_TYPES}
        rules={SAMPLE_RULES}
        onViewRulesForType={onViewRulesForType}
      />,
    );

    expect(screen.getByRole("columnheader", { name: "Правила для типу" })).toBeInTheDocument();

    const kitchenRow = screen.getByText("101 · Кухня").closest("tr")!;
    expect(within(kitchenRow).getByText("Для типу")).toBeInTheDocument();
    expect(
      within(kitchenRow).getByText("Крок сітки теплових сповіщувачів у кухнях (до 3,5 м)"),
    ).toBeInTheDocument();
    fireEvent.click(within(kitchenRow).getByRole("button", { name: /Усі правила \(2\)/ }));
    expect(onViewRulesForType).toHaveBeenCalledWith("kitchen");

    const officeRow = screen.getByText("102 · Кабінет").closest("tr")!;
    expect(within(officeRow).getByText("Загальне")).toBeInTheDocument();
    expect(
      within(officeRow).getByText("Крок сітки димових сповіщувачів (висота до 3,5 м)"),
    ).toBeInTheDocument();

    const untypedRow = screen.getByText("103 · Без типу").closest("tr")!;
    expect(within(untypedRow).getByText("недостатньо даних")).toBeInTheDocument();
    expect(within(untypedRow).getByText("Тип не визначено")).toBeInTheDocument();
    expect(within(untypedRow).getByText("Не обрано тип приміщення")).toBeInTheDocument();

    // Blocking alert explicitly calls out mandatory room type for placement
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Для 103 оберіть тип.");
    expect(alert).toHaveTextContent("Тип приміщення обов’язковий для розміщення приладів.");
  });

  it("enforces mandatory room type even for zoned rooms in blocking reasons and actions", () => {
    const zonedUntyped: Room = {
      id: "r-zoned",
      number: "201",
      name: "Хол із зонами",
      roomType: "unknown",
      height: null,
      area: 45,
      source: "auto",
      isConfirmed: true,
    };
    const zonedIds = new Set(["r-zoned"]);
    expect(getRoomBlockingReasons([zonedUntyped], false, zonedIds)).toEqual(["? Недостатньо даних"]);
    const actionText = formatBlockingActions([zonedUntyped], {}, zonedIds);
    expect(actionText).toContain("Для 201 оберіть тип.");
    expect(actionText).not.toContain("вкажіть висоту");
  });

  it("shows live rules preview in RoomEditForm: 'недостатньо даних' until a room type is selected", () => {
    const untypedRoom: Room = {
      id: "r-edit",
      number: "105",
      name: "Приміщення 105",
      roomType: null,
      height: 3.0,
      area: 20,
      source: "auto",
      isConfirmed: true,
    };

    renderWithClient(
      <RoomEditForm room={untypedRoom} roomTypes={DEFAULT_ROOM_TYPES} rules={SAMPLE_RULES} />,
    );

    const preview = screen.getByRole("region", { name: "Правила для обраного типу" });
    expect(within(preview).getByText("недостатньо даних")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Тип приміщення"), { target: { value: "kitchen" } });
    expect(within(preview).queryByText("недостатньо даних")).not.toBeInTheDocument();
    expect(
      within(preview).getByText("Крок сітки теплових сповіщувачів у кухнях (до 3,5 м)"),
    ).toBeInTheDocument();
  });

  it("evaluates zoned room rules per zone in RoomsTable: excludes >=5m rule on 3m/4m zones, keeps unrestricted rule, and marks unknown-height zone as 'висоту не перевірено'", () => {
    const ruleFrom5m: Rule = {
      id: "r-from-5m",
      rule: "Правило для висоти від 5 м",
      value: "7 м",
      room_type: null,
      room_height_min: 5,
      room_height_max: null,
      document: "ДБН В.2.5-56:2014",
      clause: "Додаток Б",
      link: null,
      status: "verified",
      checked_at: "2026-12-04T10:00:00Z",
    };
    const unrestrictedRule: Rule = {
      id: "r-unrestricted",
      rule: "Правило без обмежень висоти",
      value: "65 дБА",
      room_type: null,
      room_height_min: null,
      room_height_max: null,
      document: "ДСТУ EN 54-14:2021",
      clause: "6.7.2",
      link: null,
      status: "verified",
      checked_at: "2026-12-04T10:00:00Z",
    };
    const testRules = [ruleFrom5m, unrestrictedRule];

    // 1. Room fully divided into 3 m and 4 m zones: >= 5 m rule must NOT appear as applicable anywhere
    const knownZonesRoom: RoomWithZones = {
      id: "room-3-4",
      number: "301",
      name: "Зала 3–4 м",
      roomType: "hall",
      height: null,
      area: 60,
      source: "auto",
      isConfirmed: true,
      zones: [
        { id: "z-3", name: "Низька 3 м", height: 3, area: 30 },
        { id: "z-4", name: "Середня 4 м", height: 4, area: 30 },
      ],
    };

    const { rerender } = renderWithClient(
      <RoomsTable rooms={[knownZonesRoom]} roomTypes={DEFAULT_ROOM_TYPES} rules={testRules} />,
    );

    expect(screen.queryByText("Правило для висоти від 5 м")).not.toBeInTheDocument();
    expect(screen.queryByText(HEIGHT_UNVERIFIED_TEXT)).not.toBeInTheDocument();

    const parentRow = screen.getByText("301 · Зала 3–4 м").closest("tr")!;
    expect(within(parentRow).getByText("Правило без обмежень висоти")).toBeInTheDocument();

    const zone3Row = screen.getByLabelText("Зона Низька 3 м приміщення Зала 3–4 м");
    expect(within(zone3Row).getByText("Правило без обмежень висоти")).toBeInTheDocument();
    expect(within(zone3Row).queryByText("Правило для висоти від 5 м")).not.toBeInTheDocument();

    const zone4Row = screen.getByLabelText("Зона Середня 4 м приміщення Зала 3–4 м");
    expect(within(zone4Row).getByText("Правило без обмежень висоти")).toBeInTheDocument();
    expect(within(zone4Row).queryByText("Правило для висоти від 5 м")).not.toBeInTheDocument();

    // 2. Add a zone without height (null): >= 5 m rule is marked 'висоту не перевірено' (NOT applicable),
    // while unrestricted rule stays applicable in all zones and the parent row.
    const mixedZonesRoom: RoomWithZones = {
      ...knownZonesRoom,
      zones: [
        { id: "z-3", name: "Низька 3 м", height: 3, area: 20 },
        { id: "z-4", name: "Середня 4 м", height: 4, area: 20 },
        { id: "z-missing", name: "Без висоти", height: null, area: 20 },
      ],
    };

    const freshClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    rerender(
      <QueryClientProvider client={freshClient}>
        <RoomsTable rooms={[mixedZonesRoom]} roomTypes={DEFAULT_ROOM_TYPES} rules={testRules} />
      </QueryClientProvider>,
    );

    // 3 m and 4 m zones still do NOT show >= 5 m rule at all
    const updatedZone3 = screen.getByLabelText("Зона Низька 3 м приміщення Зала 3–4 м");
    expect(within(updatedZone3).queryByText("Правило для висоти від 5 м")).not.toBeInTheDocument();
    expect(within(updatedZone3).getByText("Правило без обмежень висоти")).toBeInTheDocument();

    const updatedZone4 = screen.getByLabelText("Зона Середня 4 м приміщення Зала 3–4 м");
    expect(within(updatedZone4).queryByText("Правило для висоти від 5 м")).not.toBeInTheDocument();
    expect(within(updatedZone4).getByText("Правило без обмежень висоти")).toBeInTheDocument();

    // Zone without height: unrestricted rule is applicable, >= 5 m rule is explicitly marked 'висоту не перевірено'
    const missingHeightZone = screen.getByLabelText("Зона Без висоти приміщення Зала 3–4 м");
    const zoneApplicable = missingHeightZone.querySelector('[data-slot="zone-applicable-rules"]') as HTMLElement;
    const zoneUnverified = missingHeightZone.querySelector('[data-slot="zone-height-unverified-rules"]') as HTMLElement;
    expect(zoneApplicable).toBeInTheDocument();
    expect(within(zoneApplicable).getByText("Правило без обмежень висоти")).toBeInTheDocument();
    expect(within(zoneApplicable).queryByText("Правило для висоти від 5 м")).not.toBeInTheDocument();
    expect(zoneUnverified).toBeInTheDocument();
    expect(within(zoneUnverified).getByText(HEIGHT_UNVERIFIED_TEXT)).toBeInTheDocument();
    expect(within(zoneUnverified).getByText("Правило для висоти від 5 м")).toBeInTheDocument();

    // Parent row never reports >= 5 m rule inside room-applicable-rules
    const updatedParent = screen.getByText("301 · Зала 3–4 м").closest("tr")!;
    const roomApplicable = updatedParent.querySelector('[data-slot="room-applicable-rules"]') as HTMLElement;
    const roomUnverified = updatedParent.querySelector('[data-slot="room-height-unverified-rules"]') as HTMLElement;
    expect(within(roomApplicable).getByText("Правило без обмежень висоти")).toBeInTheDocument();
    expect(within(roomApplicable).queryByText("Правило для висоти від 5 м")).not.toBeInTheDocument();
    expect(within(roomUnverified).getByText(HEIGHT_UNVERIFIED_TEXT)).toBeInTheDocument();
    expect(within(roomUnverified).getByText("Правило для висоти від 5 м")).toBeInTheDocument();
  });

  it("keeps preliminary zone rule selection unfiltered by historical skippedZoneReasons and shows last-placement skips separately in RoomsTable", () => {
    const ruleFrom5m: Rule = {
      id: "r-from-5m",
      rule: "Правило для висоти від 5 м",
      value: "7 м",
      room_type: null,
      room_height_min: 5,
      room_height_max: null,
      document: "ДБН В.2.5-56:2014",
      clause: "Додаток Б",
      link: null,
      status: "verified",
      checked_at: "2026-12-04T10:00:00Z",
    };
    const unrestrictedRule: Rule = {
      id: "r-unrestricted",
      rule: "Правило без обмежень висоти",
      value: "65 дБА",
      room_type: null,
      room_height_min: null,
      room_height_max: null,
      document: "ДСТУ EN 54-14:2021",
      clause: "6.7.2",
      link: null,
      status: "verified",
      checked_at: "2026-12-04T10:00:00Z",
    };
    const testRules = [ruleFrom5m, unrestrictedRule];

    const editedRoom: RoomWithZones = {
      id: "room-edited",
      number: "302",
      name: "Зала після редагування",
      roomType: "hall",
      height: null,
      area: 50,
      source: "auto",
      isConfirmed: true,
      zones: [
        { id: "z-3m", name: "Всередині 3 м", height: 3, area: 25 },
        { id: "z-6m", name: "Зовні 6 м", height: 6, area: 25 },
      ],
    };

    // 1. Without backend geometry verification result: explicitly labeled as preliminary selection
    const { rerender } = renderWithClient(
      <RoomsTable rooms={[editedRoom]} roomTypes={DEFAULT_ROOM_TYPES} rules={testRules} />,
    );
    const preliminaryParent = screen.getByText("302 · Зала після редагування").closest("tr")!;
    expect(
      within(preliminaryParent).getByText(PRELIMINARY_ZONE_SELECTION_TEXT),
    ).toBeInTheDocument();

    // 2. With backend placement report where 6 m zone is outside contour and uncovered remainder is skipped:
    const outsideReason = "Зона виходить за межі приміщення. Скоригуйте її контур на плані.";
    const remainderReason = "Не вся площа приміщення покрита зонами висоти";
    const backendReport = parsePlacementReport({
      placement_status: "partial",
      skipped: [
        {
          room_id: "room-edited",
          zone_id: "z-6m",
          name: "Зала після редагування",
          zone_name: "Зовні 6 м",
          scope: "zone",
          reason: outsideReason,
        },
        {
          room_id: "room-edited",
          zone_id: null,
          name: "Зала після редагування",
          zone_name: "Решта приміщення",
          scope: "remainder",
          reason: remainderReason,
        },
      ],
    });

    const verifiedClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    rerender(
      <QueryClientProvider client={verifiedClient}>
        <RoomsTable
          rooms={[editedRoom]}
          roomTypes={DEFAULT_ROOM_TYPES}
          rules={testRules}
          placementReport={backendReport}
        />
      </QueryClientProvider>,
    );

    const parentWithReport = screen.getByText("302 · Зала після редагування").closest("tr")!;
    // Preliminary notice ALWAYS remains visible (GET does not attest report freshness against current geometry)
    expect(
      within(parentWithReport).getByText(PRELIMINARY_ZONE_SELECTION_TEXT),
    ).toBeInTheDocument();
    // Historical skips from placementReport MUST NOT filter out >= 5 m from preliminary candidates
    const parentApplicable = parentWithReport.querySelector(
      '[data-slot="room-applicable-rules"]',
    ) as HTMLElement;
    expect(within(parentApplicable).getByText("Правило для висоти від 5 м")).toBeInTheDocument();
    expect(within(parentApplicable).getByText("Правило без обмежень висоти")).toBeInTheDocument();

    // Skips from the report are isolated in a separate "last placement data" section
    const lastPlacementSkips = parentWithReport.querySelector(
      '[data-slot="room-last-placement-skips"]',
    ) as HTMLElement;
    expect(lastPlacementSkips).toBeInTheDocument();
    expect(within(lastPlacementSkips).getByText("Дані останнього розміщення:")).toBeInTheDocument();
    expect(
      within(lastPlacementSkips).getByText("Пропущено зон при останньому розміщенні: 1"),
    ).toBeInTheDocument();
    expect(
      within(lastPlacementSkips).getByText(`Решта приміщення (пропущено): ${remainderReason}`),
    ).toBeInTheDocument();

    // Inside 3 m zone keeps only unrestricted rule
    const insideZoneRow = screen.getByLabelText("Зона Всередині 3 м приміщення Зала після редагування");
    expect(within(insideZoneRow).getByText("Правило без обмежень висоти")).toBeInTheDocument();
    expect(within(insideZoneRow).queryByText("Правило для висоти від 5 м")).not.toBeInTheDocument();

    // 6 m zone keeps >= 5 m among its preliminary candidates AND shows previous skip strictly in history
    const sixMeterZoneRow = screen.getByLabelText("Зона Зовні 6 м приміщення Зала після редагування");
    const sixMeterCandidates = sixMeterZoneRow.querySelector(
      '[data-slot="zone-applicable-rules"]',
    ) as HTMLElement;
    expect(within(sixMeterCandidates).getByText("Правило для висоти від 5 м")).toBeInTheDocument();
    expect(within(sixMeterCandidates).getByText("Правило без обмежень висоти")).toBeInTheDocument();
    const sixMeterHistory = sixMeterZoneRow.querySelector(
      '[data-slot="zone-last-placement-skip"]',
    ) as HTMLElement;
    expect(sixMeterHistory).toBeInTheDocument();
    expect(
      within(sixMeterHistory).getByText("Дані останнього розміщення: зону пропущено"),
    ).toBeInTheDocument();
    expect(within(sixMeterHistory).getByText(outsideReason)).toBeInTheDocument();
  });
});

describe("RulesTable room-type filtering and grouping + DrawingDetail integration", () => {
  it("renders Ukrainian room-type labels, filters by room type, and toggles room-type grouping", () => {
    const { rerender } = render(
      <RulesTable
        rules={SAMPLE_RULES}
        roomTypes={DEFAULT_ROOM_TYPES}
        roomTypeFilter={ALL_ROOM_TYPES_FILTER}
      />,
    );

    const table = screen.getByRole("table");
    expect(within(table).getByRole("columnheader", { name: "Тип приміщення" })).toBeInTheDocument();
    expect(within(table).getAllByText("Кухня")).toHaveLength(2);
    expect(within(table).getByText("Спальне приміщення")).toBeInTheDocument();
    expect(within(table).getByText("Коридор, шлях евакуації")).toBeInTheDocument();
    expect(within(table).getByText("Усі типи приміщень")).toBeInTheDocument();

    // Toggle grouping by room type
    const groupBtn = screen.getByRole("button", { name: "Групувати за типом приміщення" });
    expect(groupBtn).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(groupBtn);
    expect(groupBtn).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("region", { name: "Правила для типу: Кухня" })).toBeInTheDocument();
    expect(
      screen.getByRole("region", { name: "Правила для типу: Спальне приміщення" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("region", { name: "Правила для типу: Усі типи приміщень (загальні)" }),
    ).toBeInTheDocument();

    // Filter to kitchen (shows kitchen-specific + universal, excludes sleeping_room & corridor)
    rerender(
      <RulesTable
        rules={SAMPLE_RULES}
        roomTypes={DEFAULT_ROOM_TYPES}
        roomTypeFilter="kitchen"
      />,
    );
    expect(
      screen.getByText("Крок сітки теплових сповіщувачів у кухнях (до 3,5 м)"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Крок сітки димових сповіщувачів (висота до 3,5 м)"),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Вимоги до оповіщувачів у спальних приміщеннях"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Ширина шляхів евакуації")).not.toBeInTheDocument();
  });

  it("links RoomsTable room-type rules to the DrawingDetail 'Правила й норми' tab with room-type filter and untyped warning", async () => {
    vi.mocked(fetchRules).mockResolvedValue(SAMPLE_RULES);

    const drawingResult: DrawingResult = {
      drawing: {
        id: "dwg-248",
        ownerId: "user-1",
        originalFileName: "office-kitchen.dxf",
        storagePath: "drawings/office-kitchen.dxf",
        resolvedUnits: "m",
        status: "processed",
        errorMessage: null,
        createdAt: "2026-12-08T10:00:00Z",
      },
      rooms: [
        {
          id: "room-k",
          drawingId: "dwg-248",
          name: "Кухня 101",
          type: "kitchen",
          height: 3.0,
          area: 18,
          polygon: [{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 4.5 }, { x: 0, y: 4.5 }],
          source: "auto",
          confirmed: true,
        },
        {
          id: "room-missing",
          drawingId: "dwg-248",
          name: "Кімната 102",
          type: null,
          height: 3.0,
          area: 20,
          polygon: [{ x: 4, y: 0 }, { x: 8, y: 0 }, { x: 8, y: 5 }, { x: 4, y: 5 }],
          source: "auto",
          confirmed: true,
        },
      ],
      devices: [],
      sourceDownloadUrl: "https://example.test/source.dxf",
      sourceDownloadUrlExpiresAt: "2099-01-01T00:00:00Z",
      downloadUrl: "https://example.test/result.dxf",
      downloadUrlExpiresAt: "2099-01-01T00:00:00Z",
    };

    renderWithClient(
      <DrawingDetail
        id="dwg-248"
        initialTab="rooms"
        api={{
          getDrawing: vi.fn().mockResolvedValue(drawingResult),
          processDrawing: vi.fn(),
          placeDrawing: vi.fn(),
        }}
      />,
    );

    // Placement is blocked because room-missing has no room type
    const placeButton = await screen.findByRole("button", { name: "Розмістити" });
    expect(placeButton).toBeDisabled();

    // Kitchen row shows kitchen-specific rule and button to open filtered Rules tab
    const kitchenLink = await screen.findByRole("button", { name: /Усі правила \(2\)/ });
    const missingRow = screen.getByText("Кімната 102").closest("tr")!;
    expect(within(missingRow).getByText("недостатньо даних")).toBeInTheDocument();

    fireEvent.click(kitchenLink);

    // Switched to 'Правила й норми' tab pre-filtered to 'kitchen'
    expect(screen.getByRole("tab", { name: "Правила й норми" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(
      screen.getByText(/Для 1 приміщення не задано тип — статус «недостатньо даних»/),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Кухня (1)" })).toHaveAttribute("aria-pressed", "true");
    expect(
      screen.getByText("Крок сітки теплових сповіщувачів у кухнях (до 3,5 м)"),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Вимоги до оповіщувачів у спальних приміщеннях"),
    ).not.toBeInTheDocument();

    // Clicking "Усі типи" chip reveals all rules
    fireEvent.click(screen.getByRole("button", { name: "Усі типи" }));
    expect(
      screen.getByText("Вимоги до оповіщувачів у спальних приміщеннях"),
    ).toBeInTheDocument();
  });

  it("keeps 'Попередній відбір' visible after contour edit and full DrawingDetail remount with stale placementReport from GET", async () => {
    const ruleFrom5m: Rule = {
      id: "r-from-5m",
      rule: "Правило для висоти від 5 м",
      value: "7 м",
      room_type: null,
      room_height_min: 5,
      room_height_max: null,
      document: "ДБН В.2.5-56:2014",
      clause: "Додаток Б",
      link: null,
      status: "verified",
      checked_at: "2026-12-04T10:00:00Z",
    };
    const unrestrictedRule: Rule = {
      id: "r-unrestricted",
      rule: "Правило без обмежень висоти",
      value: "65 дБА",
      room_type: null,
      room_height_min: null,
      room_height_max: null,
      document: "ДСТУ EN 54-14:2021",
      clause: "6.7.2",
      link: null,
      status: "verified",
      checked_at: "2026-12-04T10:00:00Z",
    };

    vi.mocked(fetchRules).mockResolvedValue([ruleFrom5m, unrestrictedRule]);
    vi.mocked(planFeaturesApi.zones).mockResolvedValue([
      {
        id: "z-3m",
        roomId: "room-hall",
        drawingId: "dwg-reload",
        name: "Всередині 3 м",
        height: 3,
        area: 25,
        polygon: [{ x: 0, y: 0 }, { x: 5, y: 0 }, { x: 5, y: 5 }, { x: 0, y: 5 }],
      },
      {
        id: "z-6m",
        roomId: "room-hall",
        drawingId: "dwg-reload",
        name: "Зовні 6 м",
        height: 6,
        area: 25,
        polygon: [{ x: 5, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 5 }, { x: 5, y: 5 }],
      },
    ]);

    const stalePlacementReport = parsePlacementReport({
      placement_status: "complete",
      skipped: [],
    });

    const beforeContourEdit: DrawingResultView = {
      drawing: {
        id: "dwg-reload",
        ownerId: "user-1",
        originalFileName: "zoned-hall.dxf",
        storagePath: "drawings/zoned-hall.dxf",
        resolvedUnits: "m",
        status: "processed",
        errorMessage: null,
        createdAt: "2026-12-08T10:00:00Z",
      },
      rooms: [
        {
          id: "room-hall",
          drawingId: "dwg-reload",
          name: "Зала",
          type: "hall",
          height: null,
          area: 50,
          polygon: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 5 }, { x: 0, y: 5 }],
          source: "auto",
          confirmed: true,
        },
      ],
      devices: [],
      sourceDownloadUrl: "https://example.test/source.dxf",
      sourceDownloadUrlExpiresAt: "2099-01-01T00:00:00Z",
      downloadUrl: "https://example.test/result.dxf",
      downloadUrlExpiresAt: "2099-01-01T00:00:00Z",
      placementReport: stalePlacementReport,
    };

    // 1. Initial mount after placement on the original contour (both 3 m and 6 m inside)
    const firstMount = renderWithClient(
      <DrawingDetail
        id="dwg-reload"
        initialTab="rooms"
        api={{
          getDrawing: vi.fn().mockResolvedValue(beforeContourEdit),
          processDrawing: vi.fn(),
          placeDrawing: vi.fn(),
        }}
      />,
    );

    const initialRow = (await screen.findByText("Зала")).closest("tr")!;
    expect(
      await within(initialRow).findByText(PRELIMINARY_ZONE_SELECTION_TEXT),
    ).toBeInTheDocument();

    // 2. Simulate contour PATCH (shrunk to 0..5 x 0..5 so 6 m zone is now outside) + full page reload:
    // unmount and remount DrawingDetail fresh with GET returning new room geometry + old placementReport.
    firstMount.unmount();

    const afterContourEditReload: DrawingResultView = {
      ...beforeContourEdit,
      rooms: [
        {
          ...beforeContourEdit.rooms[0],
          area: 25,
          polygon: [{ x: 0, y: 0 }, { x: 5, y: 0 }, { x: 5, y: 5 }, { x: 0, y: 5 }],
        },
      ],
      placementReport: stalePlacementReport,
    };

    const secondMount = renderWithClient(
      <DrawingDetail
        id="dwg-reload"
        initialTab="rooms"
        api={{
          getDrawing: vi.fn().mockResolvedValue(afterContourEditReload),
          processDrawing: vi.fn(),
          placeDrawing: vi.fn(),
        }}
      />,
    );

    const reloadedRow = (await screen.findByText("Зала")).closest("tr")!;
    // Even after reload with stale placementReport from GET, "Попередній відбір" MUST remain visible
    expect(
      await within(reloadedRow).findByText(PRELIMINARY_ZONE_SELECTION_TEXT),
    ).toBeInTheDocument();

    // 3. Inverse reload scenario: last placement skipped the 6 m zone as out-of-contour (+ uncovered remainder),
    // then the contour was FIXED back to 0..10 x 0..5 so the 6 m zone is now INSIDE, and the page was reloaded
    // (unmount + fresh remount with GET returning the corrected contour + stale partial placementReport).
    // Assert BOTH:
    // - >= 5 m rule IS present among preliminary candidates for the room and for the corrected 6 m zone;
    // - "Попередній відбір" stays visible and the previous skip remains ONLY in the historical section.
    secondMount.unmount();

    const outsideReason = "Зона виходить за межі приміщення. Скоригуйте її контур на плані.";
    const remainderReason = "Не вся площа приміщення покрита зонами висоти";
    const stalePartialReport = parsePlacementReport({
      placement_status: "partial",
      skipped: [
        {
          room_id: "room-hall",
          zone_id: "z-6m",
          name: "Зала",
          zone_name: "Зовні 6 м",
          scope: "zone",
          reason: outsideReason,
        },
        {
          room_id: "room-hall",
          zone_id: null,
          name: "Зала",
          zone_name: "Решта приміщення",
          scope: "remainder",
          reason: remainderReason,
        },
      ],
    });

    const fixedContourWithStaleSkipReport: DrawingResultView = {
      ...beforeContourEdit,
      // Corrected contour now encompasses both 3 m (0..5) and 6 m (5..10) zones
      rooms: [
        {
          ...beforeContourEdit.rooms[0],
          area: 50,
          polygon: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 5 }, { x: 0, y: 5 }],
        },
      ],
      placementReport: stalePartialReport,
    };

    renderWithClient(
      <DrawingDetail
        id="dwg-reload"
        initialTab="rooms"
        api={{
          getDrawing: vi.fn().mockResolvedValue(fixedContourWithStaleSkipReport),
          processDrawing: vi.fn(),
          placeDrawing: vi.fn(),
        }}
      />,
    );

    const fixedRow = (await screen.findByText("Зала")).closest("tr")!;
    expect(
      await within(fixedRow).findByText(PRELIMINARY_ZONE_SELECTION_TEXT),
    ).toBeInTheDocument();

    // >= 5 m rule IS included among preliminary candidates on the room row (NOT filtered out by stale skip)
    const fixedRoomCandidates = fixedRow.querySelector(
      '[data-slot="room-applicable-rules"]',
    ) as HTMLElement;
    expect(within(fixedRoomCandidates).getByText("Правило для висоти від 5 м")).toBeInTheDocument();
    expect(within(fixedRoomCandidates).getByText("Правило без обмежень висоти")).toBeInTheDocument();

    // Historical skip & remainder appear strictly in the separate last-placement data box
    const skipsBox = fixedRow.querySelector(
      '[data-slot="room-last-placement-skips"]',
    ) as HTMLElement;
    expect(skipsBox).toBeInTheDocument();
    expect(within(skipsBox).getByText("Дані останнього розміщення:")).toBeInTheDocument();
    expect(
      within(skipsBox).getByText("Пропущено зон при останньому розміщенні: 1"),
    ).toBeInTheDocument();
    expect(
      within(skipsBox).getByText(`Решта приміщення (пропущено): ${remainderReason}`),
    ).toBeInTheDocument();

    // 3 m zone row has only the unrestricted rule
    const threeMeterRow = screen.getByLabelText("Зона Всередині 3 м приміщення Зала");
    expect(within(threeMeterRow).getByText("Правило без обмежень висоти")).toBeInTheDocument();
    expect(within(threeMeterRow).queryByText("Правило для висоти від 5 м")).not.toBeInTheDocument();

    // Corrected 6 m zone row has >= 5 m rule among its preliminary candidates AND keeps previous skip only in history
    const correctedSixMeterRow = screen.getByLabelText("Зона Зовні 6 м приміщення Зала");
    const zoneCandidates = correctedSixMeterRow.querySelector(
      '[data-slot="zone-applicable-rules"]',
    ) as HTMLElement;
    expect(within(zoneCandidates).getByText("Правило для висоти від 5 м")).toBeInTheDocument();
    expect(within(zoneCandidates).getByText("Правило без обмежень висоти")).toBeInTheDocument();
    const zoneHistory = correctedSixMeterRow.querySelector(
      '[data-slot="zone-last-placement-skip"]',
    ) as HTMLElement;
    expect(zoneHistory).toBeInTheDocument();
    expect(
      within(zoneHistory).getByText("Дані останнього розміщення: зону пропущено"),
    ).toBeInTheDocument();
    expect(within(zoneHistory).getByText(outsideReason)).toBeInTheDocument();

    // Restore default empty zones mock for subsequent tests
    vi.mocked(planFeaturesApi.zones).mockResolvedValue([]);
  });

  it("distinguishes missing scope, empty roomTypes [], unknown, explicit null, and specific 'office' across adapter -> resolver -> RoomsTable & RulesTable", () => {
    const rawApiRecords = [
      {
        id: "r-missing",
        rule: "Правило без поля області",
        value: "5 м",
        document: "ДБН",
        clause: "1.1",
        status: "verified",
      },
      {
        id: "r-general",
        rule: "Підтверджене загальне правило",
        value: "9 м",
        room_type: null,
        document: "ДСТУ EN 54-14:2021",
        clause: "6.5.2",
        status: "verified",
      },
      {
        id: "r-empty-array",
        name: "Правило з порожнім roomTypes []",
        value: "6 м",
        roomTypes: [],
        document: "ДБН",
        clause: "2.1",
        verificationStatus: "verified",
      },
      {
        id: "r-unknown",
        rule: "Правило з областю unknown",
        value: "8 м",
        room_type: "unknown",
        document: "ДБН",
        clause: "3.1",
        status: "needs_verification",
      },
      {
        id: "r-office",
        rule: "Спеціальне правило для офісу",
        value: "4 м",
        room_type: "office",
        document: "ДБН",
        clause: "4.1",
        status: "verified",
      },
    ];

    // 1. Adapter (`adaptRule`): keeps omitted / `roomTypes: []` as `undefined`, preserves `null` and `"unknown"`
    const adapted = rawApiRecords.map(adaptRule);
    expect(adapted[0].room_type).toBeUndefined();
    expect(adapted[1].room_type).toBeNull();
    expect(adapted[2].room_type).toBeUndefined();
    expect(adapted[3].room_type).toBe("unknown");
    expect(adapted[4].room_type).toBe("office");

    // 2. Scope parser: only explicit `null` is `general`; missing, `[]`, and `unknown` are `not_provided`
    expect(resolveRuleRoomTypeScope(adapted[0], DEFAULT_ROOM_TYPES)).toEqual({
      kind: "not_provided",
      reason: "missing",
    });
    expect(resolveRuleRoomTypeScope(adapted[1], DEFAULT_ROOM_TYPES)).toEqual({
      kind: "general",
    });
    expect(resolveRuleRoomTypeScope(adapted[2], DEFAULT_ROOM_TYPES)).toEqual({
      kind: "not_provided",
      reason: "missing",
    });
    expect(resolveRuleRoomTypeScope(adapted[3], DEFAULT_ROOM_TYPES)).toEqual({
      kind: "not_provided",
      reason: "unknown",
    });
    expect(resolveRuleRoomTypeScope(adapted[4], DEFAULT_ROOM_TYPES)).toEqual({
      kind: "specific",
      codes: ["office"],
      rawTokens: ["office"],
      hasUnknown: false,
    });
    expect(formatRuleRoomTypeScope(adapted[0], DEFAULT_ROOM_TYPES)).toBe(NOT_PROVIDED_ROOM_TYPE_LABEL);
    expect(formatRuleRoomTypeScope(adapted[1], DEFAULT_ROOM_TYPES)).toBe(UNIVERSAL_ROOM_TYPE_LABEL);
    expect(formatRuleRoomTypeScope(adapted[2], DEFAULT_ROOM_TYPES)).toBe(NOT_PROVIDED_ROOM_TYPE_LABEL);
    expect(formatRuleRoomTypeScope(adapted[3], DEFAULT_ROOM_TYPES)).toBe(NOT_PROVIDED_ROOM_TYPE_LABEL);
    expect(
      formatRuleRoomTypeScope({ room_type: "office, unknown" }, DEFAULT_ROOM_TYPES),
    ).toBe("Офіс, кабінет · Не надано");

    // 3. Resolver (`resolveRulesForRoom` for `office`):
    // Only explicit `null` enters `generalRules`; missing / [] / `unknown` are NEVER included.
    const officeResolution = resolveRulesForRoom(adapted, "office", 3.0, DEFAULT_ROOM_TYPES);
    expect(officeResolution.status).toBe("resolved");
    if (officeResolution.status === "resolved") {
      expect(officeResolution.specificRules.map((r) => r.id)).toEqual(["r-office"]);
      expect(officeResolution.generalRules.map((r) => r.id)).toEqual(["r-general"]);
      expect(officeResolution.applicableRules.map((r) => r.id)).toEqual(["r-office", "r-general"]);
    }

    // Filter & group helpers:
    expect(filterRulesByRoomType(adapted, UNIVERSAL_ROOM_TYPE_FILTER, DEFAULT_ROOM_TYPES).map((r) => r.id)).toEqual([
      "r-general",
    ]);
    expect(filterRulesByRoomType(adapted, "office", DEFAULT_ROOM_TYPES).map((r) => r.id)).toEqual([
      "r-office",
      "r-general",
    ]);
    const groups = groupRulesByRoomType(adapted, DEFAULT_ROOM_TYPES);
    expect(groups.map((g) => g.key)).toEqual([
      "office",
      UNIVERSAL_ROOM_TYPE_FILTER,
      NOT_PROVIDED_ROOM_TYPE_GROUP,
    ]);
    expect(groups.find((g) => g.key === UNIVERSAL_ROOM_TYPE_FILTER)?.rules.map((r) => r.id)).toEqual([
      "r-general",
    ]);
    expect(groups.find((g) => g.key === NOT_PROVIDED_ROOM_TYPE_GROUP)?.rules.map((r) => r.id)).toEqual([
      "r-missing",
      "r-empty-array",
      "r-unknown",
    ]);

    // 4. `RoomsTable`: `office` row shows only specific `r-office` and explicit general `r-general`
    const officeRoom: Room = {
      id: "room-off",
      number: "101",
      name: "Кабінет",
      roomType: "office",
      height: 3.0,
      area: 20,
      source: "auto",
      isConfirmed: true,
    };
    renderWithClient(
      <RoomsTable rooms={[officeRoom]} roomTypes={DEFAULT_ROOM_TYPES} rules={adapted} />,
    );
    const officeRow = screen.getByText("101 · Кабінет").closest("tr")!;
    expect(within(officeRow).getByText("Спеціальне правило для офісу")).toBeInTheDocument();
    expect(within(officeRow).getByText("Підтверджене загальне правило")).toBeInTheDocument();
    expect(within(officeRow).queryByText("Правило без поля області")).not.toBeInTheDocument();
    expect(within(officeRow).queryByText("Правило з порожнім roomTypes []")).not.toBeInTheDocument();
    expect(within(officeRow).queryByText("Правило з областю unknown")).not.toBeInTheDocument();
    cleanup();

    // 5. `RulesTable`:
    // Full catalog shows all 5 rules, with only explicit `null` badged «Усі типи приміщень»,
    // while missing / [] / `unknown` show «Не надано» + explanation.
    const { rerender } = render(
      <RulesTable
        rules={adapted}
        roomTypes={DEFAULT_ROOM_TYPES}
        roomTypeFilter={ALL_ROOM_TYPES_FILTER}
      />,
    );

    const missingRow = screen.getByText("Правило без поля області").closest("tr")!;
    expect(missingRow.querySelector('[data-scope="not_provided"]')).toHaveTextContent(NOT_PROVIDED_ROOM_TYPE_LABEL);
    expect(within(missingRow).getByText(NOT_PROVIDED_ROOM_TYPE_EXPLANATION)).toBeInTheDocument();
    expect(within(missingRow).queryByText(UNIVERSAL_ROOM_TYPE_LABEL)).not.toBeInTheDocument();

    const emptyArrRow = screen.getByText("Правило з порожнім roomTypes []").closest("tr")!;
    expect(emptyArrRow.querySelector('[data-scope="not_provided"]')).toHaveTextContent(NOT_PROVIDED_ROOM_TYPE_LABEL);
    expect(within(emptyArrRow).queryByText(UNIVERSAL_ROOM_TYPE_LABEL)).not.toBeInTheDocument();

    const unknownRow = screen.getByText("Правило з областю unknown").closest("tr")!;
    expect(unknownRow.querySelector('[data-scope="not_provided"]')).toHaveTextContent(NOT_PROVIDED_ROOM_TYPE_LABEL);
    expect(within(unknownRow).queryByText(UNIVERSAL_ROOM_TYPE_LABEL)).not.toBeInTheDocument();

    const generalRow = screen.getByText("Підтверджене загальне правило").closest("tr")!;
    expect(generalRow.querySelector('[data-scope="universal"]')).toHaveTextContent(UNIVERSAL_ROOM_TYPE_LABEL);

    // Filter «Лише загальні (усі типи)» includes ONLY explicit `null` record
    rerender(
      <RulesTable
        rules={adapted}
        roomTypes={DEFAULT_ROOM_TYPES}
        roomTypeFilter={UNIVERSAL_ROOM_TYPE_FILTER}
      />,
    );
    expect(screen.getByText("Підтверджене загальне правило")).toBeInTheDocument();
    expect(screen.queryByText("Правило без поля області")).not.toBeInTheDocument();
    expect(screen.queryByText("Правило з порожнім roomTypes []")).not.toBeInTheDocument();
    expect(screen.queryByText("Правило з областю unknown")).not.toBeInTheDocument();
    expect(screen.queryByText("Спеціальне правило для офісу")).not.toBeInTheDocument();

    // Grouping in full catalog places unprovided rules into «Область не надано» rather than universal
    rerender(
      <RulesTable
        rules={adapted}
        roomTypes={DEFAULT_ROOM_TYPES}
        roomTypeFilter={ALL_ROOM_TYPES_FILTER}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Групувати за типом приміщення" }));
    const unprovidedGroup = screen.getByRole("region", { name: "Правила для типу: Область не надано" });
    expect(within(unprovidedGroup).getByText("Правило без поля області")).toBeInTheDocument();
    expect(within(unprovidedGroup).getByText("Правило з порожнім roomTypes []")).toBeInTheDocument();
    expect(within(unprovidedGroup).getByText("Правило з областю unknown")).toBeInTheDocument();
    const generalGroup = screen.getByRole("region", { name: "Правила для типу: Усі типи приміщень (загальні)" });
    expect(within(generalGroup).getByText("Підтверджене загальне правило")).toBeInTheDocument();
    expect(within(generalGroup).queryByText("Правило без поля області")).not.toBeInTheDocument();
  });
});
