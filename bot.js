'use strict'

// Бот-добытчик xbb: слуга по ресам. НЕ охраняет - только добывает по команде
// владельца (дерево, камень и т.п.), копит ресы в инвентаре и отдаёт по просьбе.
// Команды (только от владельца):
//   "наруби дерева [N|N стаков]"     - добыть дерево
//   "накопай камня [N|N стаков]"     - добыть камень
//   "добудь землю/песок/..."         - добыть другое
//   "хватит / стоп"                  - прекратить добычу
//   "дай / принеси"                  - подойти к владельцу и высыпать ресы
//   "выдай комплект"                 - обновить броню и инструменты (нужен op)

const mineflayer = require('mineflayer')
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder')
const toolPlugin = require('mineflayer-tool').plugin
const collectBlockPlugin = require('mineflayer-collectblock').plugin

const STONE_SET = new Set(['stone', 'deepslate', 'granite', 'diorite', 'andesite', 'tuff', 'cobblestone', 'cobbled_deepslate'])
const DIRT_SET = new Set(['dirt', 'coarse_dirt', 'rooted_dirt', 'podzol', 'mycelium', 'grass_block', 'mud'])
const SAND_SET = new Set(['sand', 'red_sand', 'gravel', 'sandstone', 'red_sandstone'])

const KIND_LABEL = { wood: 'дерево', stone: 'камень', dirt: 'земля', sand: 'песок' }

// что НЕ высыпать при "дай" (броня, инструменты, тотемы остаются)
function keepItem (name) {
  return name.includes('pickaxe') || name.includes('axe') || name.includes('shovel') ||
    name.includes('sword') || name.includes('totem') ||
    name.includes('helmet') || name.includes('chestplate') || name.includes('leggings') || name.includes('boots')
}

function matcherFor (kind) {
  if (kind === 'wood') return (b) => b && (b.name.endsWith('_log') || b.name.endsWith('_wood') || b.name.endsWith('_stem') || b.name.endsWith('_hyphae'))
  if (kind === 'stone') return (b) => b && STONE_SET.has(b.name)
  if (kind === 'dirt') return (b) => b && DIRT_SET.has(b.name)
  if (kind === 'sand') return (b) => b && SAND_SET.has(b.name)
  return (b) => b && b.name.includes(kind) // гибко по имени
}

function kindFromWord (w) {
  const s = (w || '').replace(/[^a-zа-яё_]/gi, '').toLowerCase()
  if (/дерев|дров|брев|лог/.test(s)) return 'wood'
  if (/камн|каме/.test(s)) return 'stone'
  if (/земл|грунт|дирт/.test(s)) return 'dirt'
  if (/песок|песч|гравий/.test(s)) return 'sand'
  return s || 'stone'
}

function parseCount (msg) {
  let m = msg.match(/(\d+)\s*стак/)
  if (m) return parseInt(m[1], 10) * 64
  m = msg.match(/(\d+)/)
  if (m) return parseInt(m[1], 10)
  return null // не указано - по умолчанию
}

function sleep (ms) { return new Promise((r) => setTimeout(r, ms)) }

// Правильный таймаут: НЕ засчитывать своё ожидание как успех, гасить поздние отказы
function withTimeout (p, ms, onTimeout) {
  p.catch(() => {}) // поздний отказ не должен ронять процесс
  return Promise.race([
    p.then(() => 'ok'),
    sleep(ms).then(() => 'timeout')
  ]).then((r) => {
    if (r !== 'ok') {
      try { if (onTimeout) onTimeout() } catch (e) {}
      throw new Error(`timeout ${ms}ms`)
    }
  })
}

function makeMiner (cfg, version, endAt) {
  let lastBot = null
  function spawnBot () {
    if (Date.now() > endAt) return

    // СТАРОГО бота убиваем ДО нового входа - иначе двойной вход ("logged in from another location")
    if (lastBot) {
      try { lastBot.removeAllListeners() } catch (e) {}
      try { lastBot.quit('reconnect') } catch (e) {}
      try { if (lastBot._client) lastBot._client.end() } catch (e) {}
      lastBot = null
    }

    const bot = mineflayer.createBot({
      host: cfg.host,
      port: cfg.port,
      username: cfg.name,
      version,
      auth: 'offline',
      hideErrors: true
    })
    lastBot = bot

    const mineState = { active: false, kind: null, need: 0, done: 0 }

    // ===== Совместимость с современными серверами (1.20.3+ / 26.x) =====
    try {
      bot._client.removeAllListeners('add_resource_pack')
      bot._client.removeAllListeners('resource_pack_send')
      const answerPack = (data) => {
        try {
          const uuid = data && data.uuid
          if (uuid !== undefined && uuid !== null) {
            bot._client.write('resource_pack_receive', { uuid, result: 0 })
            bot._client.write('resource_pack_receive', { uuid, result: 3 })
          } else {
            bot._client.write('resource_pack_receive', { result: 0 })
            bot._client.write('resource_pack_receive', { result: 3 })
          }
        } catch (e) { /* не смог ответить */ }
      }
      bot._client.on('add_resource_pack', answerPack)
      bot._client.on('resource_pack_send', answerPack)
      bot._client.on('keep_alive', (data) => {
        if (bot._client.state === 'configuration') {
          try { bot._client.write('keep_alive', data) } catch (e) {}
        }
      })
      bot._client.on('code_of_conduct', () => {
        try { bot._client.write('accept_code_of_conduct', {}) } catch (e) {}
      })
      bot._client.on('ping', (data) => {
        if (bot._client.state === 'configuration') {
          try { bot._client.write('pong', { id: data.id }) } catch (e) {}
        }
      })
    } catch (e) { /* старые версии протокола */ }

    bot.loadPlugin(pathfinder)
    bot.loadPlugin(toolPlugin)
    bot.loadPlugin(collectBlockPlugin)

    // Костыль: на 1.21.5+ item.enchants возвращает объект (новый компонент),
    // а mineflayer при копании ждёт массив [{name, lvl}] и падает на .concat.
    // bot.dig появляется не сразу (плагины внедряются лениво) - ставим патч при первом использовании.
    function normalizeEnchants (item) {
      try {
        const raw = (item.componentMap && item.componentMap.has('enchantments'))
          ? item.componentMap.get('enchantments').data
          : item.enchants
        if (Array.isArray(raw)) return raw
        if (raw && typeof raw === 'object') {
          const levels = raw.levels || raw
          return Object.entries(levels).map(([name, lvl]) => ({ name: String(name).replace('minecraft:', ''), lvl }))
        }
      } catch (e) { /* не разобрали */ }
      return []
    }
    function installDigPatch () {
      if (bot.__enchPatch || typeof bot.dig !== 'function') return
      bot.__enchPatch = true
      const origDig = bot.dig.bind(bot)
      bot.dig = function (block, ...rest) {
        try {
          for (const item of Object.values(bot.inventory.slots)) {
            if (item && !Array.isArray(item.enchants)) {
              Object.defineProperty(item, 'enchants', {
                value: normalizeEnchants(item),
                writable: true,
                configurable: true
              })
            }
          }
        } catch (e) { /* не смог нормализовать */ }
        return origDig(block, ...rest)
      }
    }

    // ---------- выдача топового комплекта (нужен op) ----------
    async function giveTopOutfit () {
      const n = bot.username
      try {
        bot.chat(`/clear ${n}`)
        await sleep(1200)
        const ench = (e) => `[enchantments={${e}}]`
        const items = [
          `netherite_helmet${ench('protection:4,unbreaking:3,mending:1,thorns:3,aqua_affinity:1,respiration:3')} 1`,
          `netherite_chestplate${ench('protection:4,unbreaking:3,mending:1,thorns:3')} 1`,
          `netherite_leggings${ench('protection:4,unbreaking:3,mending:1,thorns:3')} 1`,
          `netherite_boots${ench('protection:4,unbreaking:3,mending:1,thorns:3,feather_falling:4,depth_strider:3')} 1`,
          `netherite_pickaxe${ench('efficiency:5,unbreaking:3,mending:1,fortune:3')} 1`,
          `netherite_axe${ench('efficiency:5,unbreaking:3,mending:1')} 1`,
          `netherite_shovel${ench('efficiency:5,unbreaking:3,mending:1')} 1`,
          'totem_of_undying 2'
        ]
        for (const it of items) {
          bot.chat(`/give ${n} ${it}`)
          await sleep(500)
        }
        console.log(`[${cfg.name}] выдан комплект: незеритовая броня + инструменты`)
        setTimeout(() => { equipAll().catch(() => {}) }, 1500)
      } catch (e) { /* не смог */ }
    }

    async function equipAll () {
      const slotMap = { helmet: 'head', chestplate: 'torso', leggings: 'legs', boots: 'feet' }
      for (const i of bot.inventory.items()) {
        try {
          if (i.name.includes('totem')) { await bot.equip(i, 'off-hand'); continue }
          for (const [k, slot] of Object.entries(slotMap)) {
            if (i.name.includes(k)) { await bot.equip(i, slot); break }
          }
        } catch (e) { /* не тот слот */ }
      }
    }

    function stopMining () {
      mineState.active = false
      try { bot.collectBlock.cancelTask() } catch (e) { /* нечего отменять */ }
    }

    // ---------- добыча ----------
    async function mineBatch (kind, need) {
      const label = KIND_LABEL[kind] || kind
      installDigPatch()
      bot.pathfinder.movements.canDig = true // при добыче копать можно
      mineState.active = true
      mineState.kind = kind
      mineState.need = need
      mineState.done = 0
      const startY = bot.entity ? bot.entity.position.y : 0
      bot.chat(`[xbb] копаю: ${label}, цель ${need} шт.`)
      const matcher = matcherFor(kind)
      const mineDeadline = Date.now() + 180000 // не дольше 3 минут на запрос
      let fails = 0
      while (mineState.active && mineState.done < need && bot.entity && Date.now() < endAt && Date.now() < mineDeadline) {
        // упал в яму/пещеру - прекращаем, чтобы не копать глубже
        if (bot.entity.position.y < startY - 4) {
          bot.chat('[xbb] упал вниз - вылезаю обратно')
          try {
            await Promise.race([
              bot.pathfinder.goto(new goals.GoalNear(bot.entity.position.x, startY, bot.entity.position.z, 1.5)).catch(() => {}),
              sleep(8000)
            ])
            bot.pathfinder.setGoal(null)
          } catch (e) { /* не вышло */ }
          if (bot.entity.position.y < startY - 3) {
            bot.chat('[xbb] сам не вылезу - нужна помощь')
            break
          }
        }
        // ближайшие блоки РЯДОМ и на уровне - не уходим в пещеры
        const botPos = bot.entity.position
        const all = bot.findBlocks({ matching: matcher, maxDistance: cfg.mine.searchDistance, count: 24 }) || []
        const positions = all
          .filter((p) => Math.abs(p.y - startY) <= (cfg.mine.yBand || 5))
          .sort((a, b) => a.distanceTo(botPos) - b.distanceTo(botPos))
          .slice(0, 4)
        if (positions.length === 0) {
          bot.chat(`[xbb] не вижу ${label} рядом - подойди к месту и повтори`)
          break
        }
        let progress = false
        for (const pos of positions) {
          if (!mineState.active || mineState.done >= need) break
          const block = bot.blockAt(pos)
          if (!block || !matcher(block)) continue
          // взять правильный инструмент
          try {
            await withTimeout(
              new Promise((resolve, reject) => bot.tool.equipForBlock(block, {}, (err) => err ? reject(err) : resolve())),
              5000
            ).catch(() => { /* без инструмента тоже попробуем */ })
          } catch (e) { console.log(`[${cfg.name}] инструмент: ${e.message}`) }
          try {
            // БЕЗ ignoreNoPath: недостижимый блок отпадает сразу
            await withTimeout(
              bot.collectBlock.collect(block),
              12000,
              () => { try { bot.collectBlock.cancelTask() } catch (e) {} }
            )
            progress = true
            fails = 0
            mineState.done++
            if (mineState.done % 16 === 0) bot.chat(`[xbb] ${label}: добыто ${mineState.done} из ${need}`)
          } catch (e) {
            fails++
            console.log(`[${cfg.name}] не смог сломать ${block.name}: ${e.message}`)
            if (fails >= 2) break
          }
        }
        if (!progress || fails >= 2) break
      }
      const done = mineState.done
      mineState.active = false
      bot.chat(`[xbb] добыча окончена: ${label} ${done} шт. Скажи "дай" - высыплю всё.`)
    }

    // ---------- отдать ресы владельцу ----------
    async function deliver () {
      stopMining()
      try {
        const owner = Object.values(bot.players || {}).find(
          (p) => p && p.username && p.username.toLowerCase() === cfg.owner.toLowerCase()
        )
        const oe = owner && owner.entity ? owner.entity : null
        if (!oe || !oe.position) {
          bot.chat(`[xbb] не вижу владельца ${cfg.owner} - подойди ко мне`)
          return
        }
        const p = oe.position
        await safeGoto(new goals.GoalNear(p.x, p.y, p.z, 2), 15000)
        let dropped = 0
        for (const item of bot.inventory.items()) {
          if (keepItem(item.name)) continue
          try {
            await bot.tossStack(item)
            dropped++
          } catch (e) { /* не вышло */ }
        }
        bot.chat(`[xbb] высыпал ${dropped} стак(ов) ресов к ногам`)
      } catch (e) {
        bot.chat('[xbb] не смог подойти: ' + e.message)
      }
    }

    async function safeGoto (goal, timeoutMs) {
      let timer
      const timeout = new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs) })
      try {
        await Promise.race([bot.pathfinder.goto(goal).catch(() => {}), timeout])
      } finally {
        clearTimeout(timer)
        try { bot.pathfinder.setGoal(null) } catch (e) {}
      }
    }

    bot.once('spawn', () => {
      console.log(`[${cfg.name}] вошёл в игру (добытчик)`)
      const movements = new Movements(bot)
      movements.canDig = true // он же и копает
      movements.allow1by1towers = false
      movements.allowFreeMotion = false
      bot.pathfinder.setMovements(movements)
      if (bot.collectBlock) bot.collectBlock.movements = movements
      installDigPatch()
      setTimeout(() => { giveTopOutfit() }, 4000)
    })

    bot.on('respawn', () => {
      // умер - инструменты потеряны, выдаём новый комплект
      const hasTool = bot.inventory.items().some((i) => i.name.includes('pickaxe') || i.name.includes('axe'))
      if (!hasTool) setTimeout(() => { giveTopOutfit() }, 3000)
    })

    bot.on('kicked', (reason) => console.log(`[${cfg.name}] кикнут: ${JSON.stringify(reason).slice(0, 120)}`))

    // Надёжное переподключение: на ЛЮБОЙ сбой (сервер выключен, троттлинг, зависший логин)
    let closed = false
    function scheduleReconnect (reason) {
      if (closed) return
      closed = true
      try { bot.removeAllListeners() } catch (e) {}
      console.log(`[${cfg.name}] вышел из игры (${reason})`)
      if (Date.now() < endAt) {
        const wait = 30000 + Math.floor(Math.random() * 45000)
        console.log(`[${cfg.name}] переподключение через ${Math.round(wait / 1000)} сек...`)
        setTimeout(spawnBot, wait)
      }
    }
    bot.on('error', (err) => {
      console.log(`[${cfg.name}] ошибка: ${err.message}`)
      scheduleReconnect('ошибка: ' + err.message)
    })
    bot.on('end', (reason) => scheduleReconnect(reason || 'end'))

    // Watchdog: если не вошли за 90 секунд - пробуем заново
    const watchdog = setTimeout(() => {
      if (!bot.entity) scheduleReconnect('watchdog: не вошёл за 90 сек')
    }, 90000)
    bot.once('spawn', () => clearTimeout(watchdog))

    // ---------- команды владельца ----------
    bot.on('chat', (username, message) => {
      if ((username || '').toLowerCase() !== cfg.owner.toLowerCase()) return
      const msg = message.toLowerCase().trim()

      if (/(^|\s)(хватит|стоп|стой|закончил|прекрати|перестань)(\s|$)/u.test(msg)) {
        stopMining()
        bot.chat('[xbb] понял, прекращаю')
        return
      }
      if (/(^|\s)(дай|принеси|отдай|сюда)(\s|$)/u.test(msg) || /подойди ко мне|брось всё/.test(msg)) {
        deliver()
        return
      }
      if (/выдай\s+комплект|новый\s+комплект|топовый\s+комплект|экипируйся/.test(msg)) {
        giveTopOutfit()
        return
      }
      if (/наруби|сруби|надуби|наколи|дров|дерев/.test(msg)) {
        mineBatch('wood', parseCount(msg) || cfg.mine.defaultCount).catch((e) => console.log(`[${cfg.name}] ошибка добычи: ${e.message}`))
        return
      }
      const m = msg.match(/(?:накопай|нарубай|добудь|надобудай|достань|копай)\s+([а-яёa-z_]+)/u)
      if (m) {
        const kind = kindFromWord(m[1])
        mineBatch(kind, parseCount(msg) || cfg.mine.defaultCount).catch((e) => console.log(`[${cfg.name}] ошибка добычи: ${e.message}`))
        return
      }
    })
  }

  spawnBot()
}

module.exports = { makeMiner }
