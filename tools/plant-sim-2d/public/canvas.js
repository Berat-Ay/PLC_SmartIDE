(() => {
  const canvas = document.getElementById('plantCanvas')
  const ctx = canvas.getContext('2d')

  const SENSORS = [
    ['startBtn', 'StartBtn (%I0.0)'],
    ['stopBtn', 'StopBtn (%I0.1)'],
    ['entrySensor', 'EntrySensor (%I0.2)'],
    ['heightSensor', 'HeightSensor (%I0.3)'],
    ['exitSensor', 'ExitSensor (%I0.4)'],
    ['tankHighSwitch', 'TankHighSwitch (%I0.5)']
  ]

  const sensorListEl = document.getElementById('sensorFaultsList')
  const sensorSelects = {}
  for (const [key, label] of SENSORS) {
    const row = document.createElement('div')
    row.className = 'sensor-row'
    const nameSpan = document.createElement('span')
    nameSpan.textContent = label
    const sel = document.createElement('select')
    for (const [val, txt] of [
      ['normal', 'Normal'],
      ['stuck_high', 'Stuck HIGH'],
      ['stuck_low', 'Stuck LOW']
    ]) {
      const opt = document.createElement('option')
      opt.value = val
      opt.textContent = txt
      sel.appendChild(opt)
    }
    sel.addEventListener('change', () => {
      void postJson('/api/faults', { sensorOverrides: { [key]: sel.value } })
    })
    sensorSelects[key] = sel
    row.appendChild(nameSpan)
    row.appendChild(sel)
    sensorListEl.appendChild(row)
  }

  let latestState = null

  async function postJson(url, payload) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    })
    const data = await res.json()
    applyState(data)
  }

  const plcHostInput = document.getElementById('plcHostInput')
  const plcPortInput = document.getElementById('plcPortInput')
  const scaleModeSelect = document.getElementById('scaleModeSelect')
  const startToggleBtn = document.getElementById('startToggleBtn')
  const stopToggleBtn = document.getElementById('stopToggleBtn')
  const autoSpawnBtn = document.getElementById('autoSpawnBtn')
  const conveyorJamBtn = document.getElementById('conveyorJamBtn')
  const diverterJamBtn = document.getElementById('diverterJamBtn')
  const analogFaultMode = document.getElementById('analogFaultMode')
  const analogSpikeInput = document.getElementById('analogSpikeInput')
  const linkFaultSelect = document.getElementById('linkFaultSelect')

  document.getElementById('applyEndpointBtn').addEventListener('click', () => {
    void postJson('/api/config', {
      plcHost: plcHostInput.value.trim(),
      plcPort: Number(plcPortInput.value)
    })
  })
  scaleModeSelect.addEventListener('change', () => {
    void postJson('/api/config', { analogScaleMax: Number(scaleModeSelect.value) })
  })
  startToggleBtn.addEventListener('click', () => {
    const pressed = Boolean(latestState?.physics?.startBtnPressed)
    void postJson('/api/control', { action: pressed ? 'start_release' : 'start_press' })
  })
  stopToggleBtn.addEventListener('click', () => {
    const pressed = Boolean(latestState?.physics?.stopBtnPressed)
    void postJson('/api/control', { action: pressed ? 'stop_release' : 'stop_press' })
  })
  document.getElementById('spawnNormalBtn').addEventListener('click', () => {
    void postJson('/api/control', { action: 'spawn_normal' })
  })
  document.getElementById('spawnTallBtn').addEventListener('click', () => {
    void postJson('/api/control', { action: 'spawn_tall' })
  })
  autoSpawnBtn.addEventListener('click', () => {
    const cur = Boolean(latestState?.physics?.autoSpawn)
    void postJson('/api/control', { action: 'set_auto_spawn', value: !cur })
  })
  document.getElementById('resetBtn').addEventListener('click', () => {
    void postJson('/api/control', { action: 'reset' })
  })
  conveyorJamBtn.addEventListener('click', () => {
    const cur = Boolean(latestState?.physics?.faults?.conveyorJam)
    void postJson('/api/faults', { conveyorJam: !cur })
  })
  diverterJamBtn.addEventListener('click', () => {
    const cur = Boolean(latestState?.physics?.faults?.diverterJam)
    void postJson('/api/faults', { diverterJam: !cur })
  })
  analogFaultMode.addEventListener('change', () => {
    void postJson('/api/faults', {
      analogFault: {
        mode: analogFaultMode.value,
        spikeRawValue: Number(analogSpikeInput.value)
      }
    })
  })
  analogSpikeInput.addEventListener('change', () => {
    void postJson('/api/faults', {
      analogFault: {
        spikeRawValue: Number(analogSpikeInput.value)
      }
    })
  })
  linkFaultSelect.addEventListener('change', () => {
    void postJson('/api/faults', { linkFault: linkFaultSelect.value })
  })

  function applyState(state) {
    latestState = state
    const p = state.physics
    const m = state.modbus

    const badge = document.getElementById('modbusBadge')
    badge.textContent = `MODBUS: ${m.statusText.toUpperCase()} (${m.lastLatencyMs} ms)`
    badge.className = 'badge ' + (m.statusText === 'ok' ? 'ok' : m.statusText === 'silent' || m.statusText === 'busy_0x06' ? 'warn' : 'err')

    document.getElementById('countsBadge').textContent = `SORTED TALL: ${p.sortedTallCount} | EXITED NORMAL: ${p.passedNormalCount}`

    startToggleBtn.textContent = `Start (%I0.0): ${p.startBtnPressed ? 'HIGH' : 'OFF'}`
    stopToggleBtn.textContent = `Stop (%I0.1): ${p.stopBtnPressed ? 'HIGH' : 'OFF'}`
    autoSpawnBtn.textContent = `Auto-Spawn: ${p.autoSpawn ? 'ON' : 'OFF'}`
    conveyorJamBtn.textContent = `Conveyor Jam: ${p.faults.conveyorJam ? 'JAMMED' : 'OFF'}`
    conveyorJamBtn.className = 'btn ' + (p.faults.conveyorJam ? 'red' : '')
    diverterJamBtn.textContent = `Diverter Jam: ${p.faults.diverterJam ? 'JAMMED' : 'OFF'}`
    diverterJamBtn.className = 'btn ' + (p.faults.diverterJam ? 'red' : '')

    scaleModeSelect.value = String(p.analogScaleMax)
    analogFaultMode.value = p.faults.analogFault.mode
    linkFaultSelect.value = p.faults.linkFault
    for (const [key] of SENSORS) {
      sensorSelects[key].value = p.faults.sensorOverrides[key] || 'normal'
    }

    document.getElementById('coilsReadout').textContent = p.inputs.coils.map((b) => (b ? '1' : '0')).join(' ')
    document.getElementById('diReadout').textContent =
      `Conv:${p.outputs.conveyorMotor ? 1 : 0} Div:${p.outputs.diverterPusher ? 1 : 0} Drain:${p.outputs.drainValve ? 1 : 0} Alm:${p.outputs.alarmBeacon ? 1 : 0} | %Q7.0:${p.outputs.physicalRelay ? 1 : 0}`
    document.getElementById('hrReadout').textContent = `${p.inputs.tankLevelRaw} (${p.tankLevelPct.toFixed(1)}%)`
    document.getElementById('irReadout').textContent = `${p.outputs.fillValveCmdRaw} / ${p.analogScaleMax}`
  }

  function draw() {
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    if (!latestState) {
      ctx.fillStyle = '#94a3b8'
      ctx.font = '14px monospace'
      ctx.fillText('Connecting to Plant Simulator...', 280, 220)
      requestAnimationFrame(draw)
      return
    }

    const p = latestState.physics
    const out = p.outputs
    const eff = p.inputs.effectiveSensors

    // Conveyor Frame
    const beltX = 40
    const beltY = 120
    const beltW = 540
    const beltH = 54
    ctx.fillStyle = '#1b2230'
    ctx.strokeStyle = p.faults.conveyorJam ? '#ef4444' : out.conveyorMotor ? '#10b981' : '#334155'
    ctx.lineWidth = 2
    ctx.fillRect(beltX, beltY, beltW, beltH)
    ctx.strokeRect(beltX, beltY, beltW, beltH)

    // Rollers
    for (let i = 0; i <= 9; i++) {
      const rx = beltX + 20 + i * 55 + ((p.beltPhase * 55) % 55) * 0.2
      ctx.beginPath()
      ctx.arc(rx, beltY + beltH / 2, 10, 0, Math.PI * 2)
      ctx.fillStyle = '#334155'
      ctx.fill()
    }

    if (p.faults.conveyorJam) {
      ctx.fillStyle = '#ef4444'
      ctx.font = 'bold 13px monospace'
      ctx.fillText('CONVEYOR MOTOR JAMMED', beltX + 180, beltY - 12)
    }

    // Reject Chute & Diverter Pusher
    const diverterX = beltX + beltW * 0.5
    ctx.fillStyle = '#131922'
    ctx.strokeStyle = '#334155'
    ctx.fillRect(diverterX - 36, beltY + beltH, 72, 180)
    ctx.strokeRect(diverterX - 36, beltY + beltH, 72, 180)

    const pusherDrop = p.pusherExtension * 34
    ctx.fillStyle = p.faults.diverterJam ? '#f59e0b' : out.diverterPusher ? '#f59e0b' : '#64748b'
    ctx.fillRect(diverterX - 18, beltY - 46 + pusherDrop, 36, 36)
    ctx.fillStyle = '#e2e8f0'
    ctx.font = '10px monospace'
    ctx.fillText(p.faults.diverterJam ? 'PUSHER JAM' : 'PUSHER %Q0.1', diverterX - 34, beltY - 54)

    // Optical Sensors
    const drawSensor = (xFrac, label, active) => {
      const sx = beltX + xFrac * beltW
      ctx.beginPath()
      ctx.arc(sx, beltY - 12, 6, 0, Math.PI * 2)
      ctx.fillStyle = active ? '#34d399' : '#475569'
      ctx.fill()
      ctx.fillStyle = '#cbd5e1'
      ctx.font = '10px monospace'
      ctx.fillText(label, sx - 24, beltY - 22)
    }
    drawSensor(0.18, 'ENTRY %I0.2', eff.entrySensor)
    drawSensor(0.5, 'HEIGHT %I0.3', eff.heightSensor)
    drawSensor(0.88, 'EXIT %I0.4', eff.exitSensor)

    // Boxes
    for (const box of p.boxes) {
      const bx = beltX + box.x * beltW - 18
      const bh = box.tall ? 38 : 22
      const by = box.y > 0 ? beltY + beltH + box.y * 150 : beltY - bh
      ctx.fillStyle = box.tall ? '#f59e0b' : '#22d3ee'
      ctx.fillRect(bx, by, 36, bh)
      ctx.strokeStyle = '#0f172a'
      ctx.strokeRect(bx, by, 36, bh)
    }

    // Tank System (Right side)
    const tankX = 640
    const tankY = 95
    const tankW = 150
    const tankH = 230
    ctx.fillStyle = '#0f172a'
    ctx.strokeStyle = eff.tankHighSwitch ? '#ef4444' : '#475569'
    ctx.lineWidth = 2
    ctx.fillRect(tankX, tankY, tankW, tankH)
    ctx.strokeRect(tankX, tankY, tankW, tankH)

    const waterH = (p.tankLevelPct / 100) * (tankH - 6)
    ctx.fillStyle = '#0284c7'
    ctx.fillRect(tankX + 3, tankY + tankH - 3 - waterH, tankW - 6, waterH)

    // 85% high switch marker
    const highY = tankY + tankH - 3 - 0.85 * (tankH - 6)
    ctx.strokeStyle = '#ef4444'
    ctx.setLineDash([4, 4])
    ctx.beginPath()
    ctx.moveTo(tankX, highY)
    ctx.lineTo(tankX + tankW, highY)
    ctx.stroke()
    ctx.setLineDash([])
    ctx.fillStyle = '#fca5a5'
    ctx.font = '10px monospace'
    ctx.fillText('85% HIGH (%I0.5)', tankX + 6, highY - 4)

    ctx.fillStyle = '#fff'
    ctx.font = 'bold 13px monospace'
    ctx.fillText(`TANK ${p.tankLevelPct.toFixed(1)}%`, tankX + 30, tankY + tankH / 2)

    // Fill Valve (%QW64) top stream
    ctx.fillStyle = out.fillValveCmdRaw > 0 ? '#38bdf8' : '#475569'
    ctx.fillRect(tankX + tankW / 2 - 8, 42, 16, 48)
    ctx.fillStyle = '#bae6fd'
    ctx.font = '10px monospace'
    ctx.fillText(`FILL %QW64: ${out.fillValveCmdRaw}`, tankX + 12, 32)

    // Drain Valve (%Q0.2) bottom pipe
    ctx.fillStyle = out.drainValve ? '#f59e0b' : '#475569'
    ctx.fillRect(tankX + tankW / 2 - 8, tankY + tankH, 16, 44)
    ctx.fillStyle = '#fde68a'
    ctx.fillText(`DRAIN %Q0.2: ${out.drainValve ? 'OPEN' : 'SHUT'}`, tankX + 12, tankY + tankH + 62)

    // Status Indicators Bottom Left
    const drawLamp = (x, y, label, on, color) => {
      ctx.beginPath()
      ctx.arc(x, y, 11, 0, Math.PI * 2)
      ctx.fillStyle = on ? color : '#1e293b'
      ctx.fill()
      ctx.strokeStyle = '#64748b'
      ctx.stroke()
      ctx.fillStyle = '#e2e8f0'
      ctx.font = '11px monospace'
      ctx.fillText(label, x + 18, y + 4)
    }

    drawLamp(60, 355, 'Conveyor %Q0.0', out.conveyorMotor, '#10b981')
    drawLamp(60, 395, 'Physical Relay %Q7.0', out.physicalRelay, '#22d3ee')
    const blink = Math.floor(Date.now() / 250) % 2 === 0
    drawLamp(280, 355, 'Alarm Beacon %Q0.3', out.alarmBeacon && blink, '#ef4444')
    drawLamp(280, 395, 'Modbus Link', latestState.modbus.statusText === 'ok', '#10b981')

    requestAnimationFrame(draw)
  }

  function connectWs() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
    const ws = new WebSocket(`${proto}//${location.host}/ws`)
    ws.onmessage = (ev) => {
      try {
        applyState(JSON.parse(ev.data))
      } catch {
        // ignore
      }
    }
    ws.onclose = () => {
      setTimeout(connectWs, 1000)
    }
  }

  fetch('/api/state')
    .then((r) => r.json())
    .then(applyState)
    .catch(() => {})
  connectWs()
  requestAnimationFrame(draw)
})()
