// 调用层级和平铺均不按文件套框，书签仍须能区分两者。
export const LAYOUT_MODES = ['file', 'period', 'flat', 'levels'];
export const usesGroups = mode => mode === 'file' || mode === 'period';
export const normalizeMode = (mode, group) => LAYOUT_MODES.includes(mode) ? mode : group === false ? 'flat' : 'file';
