/** 未填 Key 或安全密钥时走回放，不把密钥写进返回值以外的地方。 */
export function resolveMode(config) {
  const key = config && String(config.key || '').trim()
  const securityJsCode = config && String(config.securityJsCode || '').trim()
  if (key && securityJsCode) return { mode: 'live', key, securityJsCode }
  return { mode: 'replay' }
}

export const REPLAY_LABEL = '回放，未连高德'
