'use strict'

// Точка входа: бот-добытчик xbb работает сменами по 4 часа,
// потом завершается - cron на GitHub Actions запускает заново.

const cfg = require('./config')
const { pickVersion } = require('./version')
const { makeMiner } = require('./bot')

async function main () {
  console.log(`[*] Сервер: ${cfg.host}:${cfg.port}`)
  const version = await pickVersion(cfg)
  console.log(`[*] Версия клиента: ${version}`)
  console.log(`[*] Работаю ${cfg.runMinutes} мин., затем завершусь (cron запустит заново)`)

  const endAt = Date.now() + cfg.runMinutes * 60 * 1000
  setInterval(() => {
    if (Date.now() > endAt) {
      console.log('[*] Время вышло - завершаюсь')
      process.exit(0)
    }
  }, 30000)

  makeMiner(cfg, version, endAt)
}

main().catch((e) => {
  console.log('[!] Фатально: ' + e.message)
  process.exit(1)
})
