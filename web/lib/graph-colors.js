/** 变更分类的默认配色，供画布、服务端校验和 SVG 导出共用。用户主题只修改自己的副本。 */
export const CHANGE_FILL = Object.freeze({
  existing: '#CCFFCC',
  modified: '#FFFF99',
  added: '#FFCCFF',
  deleted: '#BFBFBF',
});

export const EDGE_COLORS = Object.freeze({
  direct: '#2C2C2A',
  var: '#2C2C2A',
  added: '#D9303E',
});

export const NODE_BORDER = '#3A3A36';
export const EXTERNAL_FILL = '#FAFAF7';
export const isHexColor = v => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v);
