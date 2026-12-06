'use strict'

// Бот-добытчик xbb: слуга по ресам. НЕ охраняет - только добывает по команде
// владельца (дерево, камень и т.п.), копит ресы в инвентаре и отдаёт по просьбе.

const config = {
  name: 'xbb',
  owner: 'EHOT_EHOTbI4', // командовать может ТОЛЬКО владелец
  host: process.env.MC_HOST || 'russiarus.aternos.me',
  port: parseInt(process.env.MC_PORT || '42731', 10),
  version: process.env.MC_VERSION || 'auto',
  runMinutes: parseInt(process.env.RUN_MINUTES || '240', 10),
  mine: {
    searchDistance: 40,   // где искать блоки
    defaultCount: 64      // сколько копать без указания количества
  }
}

module.exports = config
