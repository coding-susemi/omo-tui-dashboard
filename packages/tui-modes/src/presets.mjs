export const PRESET_NAMES = Object.freeze([
  'minimal',
  'compact',
  'standard',
  'dashboard-summary',
  'overlay',
  'side-panel',
]);

export const DEFAULT_PRESET = 'standard';

export const SLOTS = Object.freeze([
  'summary',
  'widget',
  'footer',
  'status',
  'panel',
  'overlay',
  'toolRenderer',
  'entryRenderer',
  'messageRenderer',
  'theme',
  'layout',
]);

export const ADDITIVE_SLOTS = Object.freeze(['widget', 'status']);
export const EXCLUSIVE_SLOTS = Object.freeze(SLOTS.filter(slot => !ADDITIVE_SLOTS.includes(slot)));

function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function standardSummary() {
  return { mode: 'standard', maxLines: 4 };
}

const PRESET_DEFINITIONS = {
  minimal: {
    config: { panel: { enabled: false } },
    slots: { summary: { mode: 'minimal', maxLines: 1 } },
  },
  compact: {
    config: { panel: { enabled: false } },
    slots: { summary: { mode: 'compact', maxLines: 2 } },
  },
  standard: {
    config: { panel: { enabled: false } },
    slots: { summary: standardSummary() },
  },
  'dashboard-summary': {
    config: { panel: { enabled: false } },
    slots: {
      summary: { mode: 'dashboard-summary', layout: 'two-column', breakpointColumns: 80, maxLines: 4 },
    },
  },
  overlay: {
    config: { panel: { enabled: false } },
    slots: {
      summary: standardSummary(),
      overlay: {
        enabled: true,
        anchor: 'center',
        width: '86%',
        minWidth: 50,
        maxHeight: '85%',
        tabs: ['todo', 'workers', 'dag', 'collab'],
      },
    },
  },
  'side-panel': {
    config: { panel: { enabled: true, minColumns: 120 } },
    slots: {
      summary: standardSummary(),
      panel: {
        enabled: true,
        nonCapturing: true,
        anchor: 'top-right',
        width: '30%',
        minWidth: 36,
        maxColumns: 52,
        maxHeight: '65%',
      },
    },
  },
};

export const PRESETS = deepFreeze(Object.fromEntries(
  PRESET_NAMES.map(name => [name, { name, ...PRESET_DEFINITIONS[name] }]),
));

export function getPresetNames() {
  return [...PRESET_NAMES];
}
