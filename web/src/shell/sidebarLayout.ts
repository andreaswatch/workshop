export type SidebarId = "explorer" | "ai" | "opencode";
export type SidebarSide = "left" | "right";

export interface SidebarDefinition {
  id: SidebarId;
  title: string;
  shortTitle: string;
  icon: string;
  defaultSide: SidebarSide;
  defaultWidth: number;
  minWidth: number;
  maxWidth: number;
}

export const SIDEBAR_DEFINITIONS: readonly SidebarDefinition[] = [
  {
    id: "explorer",
    title: "Workshop Explorer",
    shortTitle: "Workshop",
    icon: "wrench",
    defaultSide: "left",
    defaultWidth: 275,
    minWidth: 210,
    maxWidth: 520,
  },
  {
    id: "ai",
    title: "Antigravity AI",
    shortTitle: "Antigravity",
    icon: "bot",
    defaultSide: "right",
    defaultWidth: 420,
    minWidth: 280,
    maxWidth: 760,
  },
  {
    id: "opencode",
    title: "OpenCode AI",
    shortTitle: "OpenCode",
    icon: "terminal",
    defaultSide: "right",
    defaultWidth: 420,
    minWidth: 280,
    maxWidth: 760,
  },
] as const;

export const SIDEBAR_BY_ID: Record<SidebarId, SidebarDefinition> = {
  explorer: SIDEBAR_DEFINITIONS[0],
  ai: SIDEBAR_DEFINITIONS[1],
  opencode: SIDEBAR_DEFINITIONS[2],
};

export interface SidebarLayoutState {
  left: SidebarId[];
  right: SidebarId[];
  activeLeft: SidebarId | null;
  activeRight: SidebarId | null;
  leftOpen: boolean;
  rightOpen: boolean;
  widths: Record<SidebarId, number>;
}

const STORAGE_KEY = "workshop_sidebar_layout_v1";
const LEGACY_EXPLORER_WIDTH_KEY = "workshop_explorer_width";
const LEGACY_AI_WIDTH_KEY = "workshop_ai_width";
const LEGACY_OPENCODE_WIDTH_KEY = "workshop_opencode_width";

const VALID_IDS = new Set<string>(SIDEBAR_DEFINITIONS.map((d) => d.id));

function isSidebarId(value: unknown): value is SidebarId {
  return typeof value === "string" && VALID_IDS.has(value);
}

export function clampSidebarWidth(id: SidebarId, width: number): number {
  const def = SIDEBAR_BY_ID[id];
  if (!Number.isFinite(width)) return def.defaultWidth;
  return Math.round(Math.min(def.maxWidth, Math.max(def.minWidth, width)));
}

export function createDefaultSidebarLayout(viewportWidth = typeof window !== "undefined" ? window.innerWidth : 1280): SidebarLayoutState {
  let explorerWidth = SIDEBAR_BY_ID.explorer.defaultWidth;
  let aiWidth = SIDEBAR_BY_ID.ai.defaultWidth;
  let opencodeWidth = SIDEBAR_BY_ID.opencode.defaultWidth;
  try {
    const savedExplorer = Number(localStorage.getItem(LEGACY_EXPLORER_WIDTH_KEY));
    if (savedExplorer) explorerWidth = clampSidebarWidth("explorer", savedExplorer);
    const savedAi = Number(localStorage.getItem(LEGACY_AI_WIDTH_KEY));
    if (savedAi) aiWidth = clampSidebarWidth("ai", savedAi);
    const savedOpencode = Number(localStorage.getItem(LEGACY_OPENCODE_WIDTH_KEY));
    if (savedOpencode) opencodeWidth = clampSidebarWidth("opencode", savedOpencode);
  } catch {
    // ignore storage errors
  }

  return {
    left: ["explorer"],
    right: ["ai", "opencode"],
    activeLeft: "explorer",
    activeRight: "ai",
    leftOpen: viewportWidth >= 768,
    rightOpen: viewportWidth >= 1024,
    widths: {
      explorer: explorerWidth,
      ai: aiWidth,
      opencode: opencodeWidth,
    },
  };
}

function normalizeLayout(raw: Partial<SidebarLayoutState> | null | undefined): SidebarLayoutState {
  const fallback = createDefaultSidebarLayout();
  if (!raw || typeof raw !== "object") return fallback;

  const seen = new Set<SidebarId>();
  const left: SidebarId[] = [];
  const right: SidebarId[] = [];

  for (const id of Array.isArray(raw.left) ? raw.left : []) {
    if (isSidebarId(id) && !seen.has(id)) {
      seen.add(id);
      left.push(id);
    }
  }
  for (const id of Array.isArray(raw.right) ? raw.right : []) {
    if (isSidebarId(id) && !seen.has(id)) {
      seen.add(id);
      right.push(id);
    }
  }

  // Ensure every registered sidebar exists in exactly one dock
  for (const def of SIDEBAR_DEFINITIONS) {
    if (!seen.has(def.id)) {
      if (def.defaultSide === "left") left.push(def.id);
      else right.push(def.id);
      seen.add(def.id);
    }
  }

  const activeLeft: SidebarId | null =
    isSidebarId(raw.activeLeft) && left.includes(raw.activeLeft) ? raw.activeLeft : left[0] ?? null;
  const activeRight: SidebarId | null =
    isSidebarId(raw.activeRight) && right.includes(raw.activeRight) ? raw.activeRight : right[0] ?? null;

  const rawWidths = (raw.widths && typeof raw.widths === "object" ? raw.widths : {}) as Record<string, unknown>;
  const widths: Record<SidebarId, number> = {
    explorer: clampSidebarWidth("explorer", Number(rawWidths.explorer ?? fallback.widths.explorer)),
    ai: clampSidebarWidth("ai", Number(rawWidths.ai ?? fallback.widths.ai)),
    opencode: clampSidebarWidth("opencode", Number(rawWidths.opencode ?? fallback.widths.opencode)),
  };

  return {
    left,
    right,
    activeLeft,
    activeRight,
    leftOpen: left.length > 0 ? Boolean(raw.leftOpen ?? fallback.leftOpen) : false,
    rightOpen: right.length > 0 ? Boolean(raw.rightOpen ?? fallback.rightOpen) : false,
    widths,
  };
}

export function loadSidebarLayout(): SidebarLayoutState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return createDefaultSidebarLayout();
    return normalizeLayout(JSON.parse(raw));
  } catch {
    return createDefaultSidebarLayout();
  }
}

export function saveSidebarLayout(layout: SidebarLayoutState): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(layout));
    localStorage.setItem(LEGACY_EXPLORER_WIDTH_KEY, String(layout.widths.explorer));
    localStorage.setItem(LEGACY_AI_WIDTH_KEY, String(layout.widths.ai));
    localStorage.setItem(LEGACY_OPENCODE_WIDTH_KEY, String(layout.widths.opencode));
  } catch {
    // ignore storage errors
  }
}

export function getSidebarSide(layout: SidebarLayoutState, id: SidebarId): SidebarSide {
  return layout.left.includes(id) ? "left" : "right";
}

export function getOppositeSide(side: SidebarSide): SidebarSide {
  return side === "left" ? "right" : "left";
}

export function getSidebarsOnSide(layout: SidebarLayoutState, side: SidebarSide): SidebarId[] {
  return side === "left" ? layout.left : layout.right;
}

export function getActiveSidebarOnSide(layout: SidebarLayoutState, side: SidebarSide): SidebarId | null {
  return side === "left" ? layout.activeLeft : layout.activeRight;
}

export function isSideOpen(layout: SidebarLayoutState, side: SidebarSide): boolean {
  return side === "left"
    ? layout.leftOpen && layout.activeLeft !== null && layout.left.includes(layout.activeLeft)
    : layout.rightOpen && layout.activeRight !== null && layout.right.includes(layout.activeRight);
}

export function isSidebarVisible(layout: SidebarLayoutState, id: SidebarId): boolean {
  const side = getSidebarSide(layout, id);
  return isSideOpen(layout, side) && getActiveSidebarOnSide(layout, side) === id;
}

export function toggleSidebarInLayout(layout: SidebarLayoutState, id: SidebarId): SidebarLayoutState {
  const side = getSidebarSide(layout, id);
  if (side === "left") {
    if (layout.leftOpen && layout.activeLeft === id) {
      return { ...layout, leftOpen: false };
    }
    return { ...layout, leftOpen: true, activeLeft: id };
  }
  if (layout.rightOpen && layout.activeRight === id) {
    return { ...layout, rightOpen: false };
  }
  return { ...layout, rightOpen: true, activeRight: id };
}

export function openSidebarInLayout(layout: SidebarLayoutState, id: SidebarId): SidebarLayoutState {
  const side = getSidebarSide(layout, id);
  if (side === "left") {
    return { ...layout, leftOpen: true, activeLeft: id };
  }
  return { ...layout, rightOpen: true, activeRight: id };
}

export function collapseSideInLayout(layout: SidebarLayoutState, side: SidebarSide): SidebarLayoutState {
  return side === "left" ? { ...layout, leftOpen: false } : { ...layout, rightOpen: false };
}

export function selectSidebarOnSide(layout: SidebarLayoutState, side: SidebarSide, id: SidebarId): SidebarLayoutState {
  if (side === "left" && layout.left.includes(id)) {
    return { ...layout, leftOpen: true, activeLeft: id };
  }
  if (side === "right" && layout.right.includes(id)) {
    return { ...layout, rightOpen: true, activeRight: id };
  }
  return layout;
}

/**
 * Swap the entire left and right sidebar docks (including active selection and open state).
 */
export function swapSidebarSides(layout: SidebarLayoutState): SidebarLayoutState {
  return {
    ...layout,
    left: [...layout.right],
    right: [...layout.left],
    activeLeft: layout.activeRight,
    activeRight: layout.activeLeft,
    leftOpen: layout.right.length > 0 ? layout.rightOpen : false,
    rightOpen: layout.left.length > 0 ? layout.leftOpen : false,
  };
}

/**
 * Swap a specific sidebar with the active sidebar on the opposite side.
 * If the opposite side is empty, moves the sidebar there instead.
 */
export function swapSidebarWithOpposite(layout: SidebarLayoutState, id: SidebarId): SidebarLayoutState {
  const sourceSide = getSidebarSide(layout, id);
  const targetSide = getOppositeSide(sourceSide);
  const targetList = getSidebarsOnSide(layout, targetSide);

  if (targetList.length === 0) {
    return moveSidebarToSide(layout, id, targetSide);
  }

  const targetPartner = getActiveSidebarOnSide(layout, targetSide) ?? targetList[0];
  const nextLeft = layout.left.map((item) => (item === id ? targetPartner : item === targetPartner ? id : item));
  const nextRight = layout.right.map((item) => (item === id ? targetPartner : item === targetPartner ? id : item));

  return {
    ...layout,
    left: nextLeft,
    right: nextRight,
    activeLeft: sourceSide === "left" ? targetPartner : id,
    activeRight: sourceSide === "right" ? targetPartner : id,
    leftOpen: sourceSide === "left" ? layout.rightOpen || layout.left.length > 1 : true,
    rightOpen: sourceSide === "right" ? layout.leftOpen || layout.right.length > 1 : true,
  };
}

/**
 * Move a single sidebar to the target side (docking alongside any existing sidebars on that side).
 */
export function moveSidebarToSide(layout: SidebarLayoutState, id: SidebarId, targetSide: SidebarSide): SidebarLayoutState {
  const currentSide = getSidebarSide(layout, id);
  if (currentSide === targetSide) {
    return openSidebarInLayout(layout, id);
  }

  const nextLeft = targetSide === "left" ? [...layout.left, id] : layout.left.filter((x) => x !== id);
  const nextRight = targetSide === "right" ? [...layout.right, id] : layout.right.filter((x) => x !== id);

  const nextActiveLeft =
    targetSide === "left"
      ? id
      : layout.activeLeft === id
        ? nextLeft[0] ?? null
        : layout.activeLeft;
  const nextActiveRight =
    targetSide === "right"
      ? id
      : layout.activeRight === id
        ? nextRight[0] ?? null
        : layout.activeRight;

  return {
    ...layout,
    left: nextLeft,
    right: nextRight,
    activeLeft: nextActiveLeft,
    activeRight: nextActiveRight,
    leftOpen: targetSide === "left" ? true : nextLeft.length > 0 ? layout.leftOpen : false,
    rightOpen: targetSide === "right" ? true : nextRight.length > 0 ? layout.rightOpen : false,
  };
}
