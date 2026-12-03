export type FlowPulseAnchorStyle = 'candle_offset_fade' | 'native_anchor';

export interface FlowPulseUiOptions {
  enabled: boolean;
  collapseSameDirection: boolean;
  showText: boolean;
  anchorStyle: FlowPulseAnchorStyle;
  soundEnabled: boolean;
}

export const DEFAULT_FLOW_PULSE_OPTIONS: FlowPulseUiOptions = {
  enabled: false,
  collapseSameDirection: true,
  showText: true,
  anchorStyle: 'candle_offset_fade',
  soundEnabled: false,
};

const STORAGE_KEY = 'spx_dashboard_flow_pulse_options_v1';

export function loadFlowPulseOptions(): FlowPulseUiOptions {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_FLOW_PULSE_OPTIONS };
    const parsed = JSON.parse(raw) as Partial<FlowPulseUiOptions>;
    return {
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : DEFAULT_FLOW_PULSE_OPTIONS.enabled,
      collapseSameDirection:
        typeof parsed.collapseSameDirection === 'boolean'
          ? parsed.collapseSameDirection
          : DEFAULT_FLOW_PULSE_OPTIONS.collapseSameDirection,
      showText: typeof parsed.showText === 'boolean' ? parsed.showText : DEFAULT_FLOW_PULSE_OPTIONS.showText,
      anchorStyle:
        parsed.anchorStyle === 'native_anchor' || parsed.anchorStyle === 'candle_offset_fade'
          ? parsed.anchorStyle
          : DEFAULT_FLOW_PULSE_OPTIONS.anchorStyle,
      soundEnabled:
        typeof parsed.soundEnabled === 'boolean'
          ? parsed.soundEnabled
          : DEFAULT_FLOW_PULSE_OPTIONS.soundEnabled,
    };
  } catch {
    return { ...DEFAULT_FLOW_PULSE_OPTIONS };
  }
}

export function saveFlowPulseOptions(opts: FlowPulseUiOptions): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(opts));
  } catch {
    // ignore storage errors
  }
}
