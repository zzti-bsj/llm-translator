/** 面向用户的错误文案（纯函数，可单测） */

export function httpErrorMessage(status, detail = '') {
  const hint = detail ? `：${String(detail).replace(/\s+/g, ' ').trim().slice(0, 300)}` : '';
  if (status === 400) return `请求格式被拒绝（400）${hint}`;
  if (status === 401) return `API Key 无效或已过期（401）${hint}`;
  if (status === 402) return `账户余额不足（402）${hint}`;
  if (status === 403) return `没有访问权限（403）${hint}`;
  if (status === 404) return `接口地址或模型名不对（404），请检查 Base URL 与模型名${hint}`;
  if (status === 429) return `请求太频繁或额度用尽（429），稍后再试${hint}`;
  if (status >= 500) return `服务端错误（${status}），稍后再试${hint}`;
  return `请求失败（${status}）${hint}`;
}

export function errorMessage(err) {
  const name = err?.name || '';
  const text = String(err?.message ?? err ?? '').trim();
  if (name === 'UserFacingError') return text;
  if (/Failed to fetch|NetworkError|Load failed/i.test(text)) {
    return '网络请求失败：请检查 Base URL 是否可访问，或到设置页点「授权域名」';
  }
  if (/permission|host/i.test(text)) {
    return `缺少接口域名授权：请到设置页点「授权域名」${text ? `（${text}）` : ''}`;
  }
  return text || '未知错误';
}
