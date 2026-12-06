'use strict'

// Выбор версии клиента:
//  1) если указана MC_VERSION - берём её;
//  2) иначе пингуем сервер и подбираем версию по НОМЕРУ ПРОТОКОЛА
//     (сервер 26.2 и клиент 26.1 имеют один protocol 775 - это одно и то же);
//  3) фолбэк: 26.1 / 1.21.11 / 1.20.1.

async function pickVersion (cfg) {
  const mcData = require('minecraft-data')
  const mp = require('minecraft-protocol')
  const supported = mp.supportedVersions || []
  const canUse = (v) => {
    if (supported.length && !supported.includes(v)) return false
    try { mcData(v); return true } catch (e) { return false }
  }

  const wanted = cfg.version
  if (wanted && wanted !== 'auto' && canUse(wanted)) return wanted

  let serverInfo = null
  try {
    serverInfo = await new Promise((resolve, reject) => {
      mp.ping({ host: cfg.host, port: cfg.port }, (err, res) => (err ? reject(err) : resolve(res)))
    })
  } catch (e) {
    console.log('[!] Не смог пингануть сервер: ' + e.message.slice(0, 120))
  }

  if (serverInfo && serverInfo.version) {
    const serverProtocol = serverInfo.version.protocol
    console.log(`[*] Сервер: ${serverInfo.version.name} (protocol ${serverProtocol})`)
    for (const v of supported) {
      if (!canUse(v)) continue
      try {
        const md = mcData(v)
        if (md.version.version === serverProtocol) {
          console.log(`[*] Версия клиента подобрана по протоколу: ${v}`)
          return v
        }
      } catch (e) { /* пробуем дальше */ }
    }
  }

  for (const v of ['26.1', '1.21.11', '1.20.1']) {
    if (canUse(v)) {
      console.log(`[*] Фолбэк-версия клиента: ${v}`)
      return v
    }
  }
  throw new Error('Не найдено ни одной поддерживаемой версии Minecraft')
}

module.exports = { pickVersion }
