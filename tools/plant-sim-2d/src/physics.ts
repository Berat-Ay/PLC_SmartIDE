export type SensorKey =
  | 'startBtn'
  | 'stopBtn'
  | 'entrySensor'
  | 'heightSensor'
  | 'exitSensor'
  | 'tankHighSwitch'

export type SensorFaultMode = 'normal' | 'stuck_high' | 'stuck_low'
export type AnalogFaultMode = 'none' | 'drift' | 'noise' | 'spike'
export type LinkFaultMode = 'normal' | 'silent' | 'drop_socket'
export type AnalogScaleMode = 27648 | 1000

export interface AnalogFaultConfig {
  mode: AnalogFaultMode
  driftOffsetPct: number
  noiseAmpPct: number
  spikeRawValue: number
}

export interface FaultConfig {
  sensorOverrides: Record<SensorKey, SensorFaultMode>
  conveyorJam: boolean
  diverterJam: boolean
  analogFault: AnalogFaultConfig
  linkFault: LinkFaultMode
}

export interface FaultConfigPatch {
  sensorOverrides?: Partial<Record<SensorKey, SensorFaultMode>>
  conveyorJam?: boolean
  diverterJam?: boolean
  analogFault?: Partial<AnalogFaultConfig>
  linkFault?: LinkFaultMode
}

export interface PlcOutputs {
  conveyorMotor: boolean
  diverterPusher: boolean
  drainValve: boolean
  alarmBeacon: boolean
  physicalRelay: boolean
  fillValveCmdRaw: number
}

export interface PlantInputs {
  coils: boolean[]
  tankLevelRaw: number
  rawSensors: Record<SensorKey, boolean>
  effectiveSensors: Record<SensorKey, boolean>
}

export interface BoxEntity {
  id: number
  x: number
  y: number
  tall: boolean
  state: 'on_belt' | 'diverting' | 'diverted' | 'exited'
}

export interface PlantSnapshot {
  simTimeSec: number
  boxes: BoxEntity[]
  tankLevelPct: number
  analogScaleMax: AnalogScaleMode
  autoSpawn: boolean
  startBtnPressed: boolean
  stopBtnPressed: boolean
  pusherExtension: number
  beltPhase: number
  sortedTallCount: number
  passedNormalCount: number
  inputs: PlantInputs
  outputs: PlcOutputs
  faults: FaultConfig
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v))
}

export function createDefaultFaultConfig(): FaultConfig {
  return {
    sensorOverrides: {
      startBtn: 'normal',
      stopBtn: 'normal',
      entrySensor: 'normal',
      heightSensor: 'normal',
      exitSensor: 'normal',
      tankHighSwitch: 'normal'
    },
    conveyorJam: false,
    diverterJam: false,
    analogFault: {
      mode: 'none',
      driftOffsetPct: 12,
      noiseAmpPct: 6,
      spikeRawValue: 32000
    },
    linkFault: 'normal'
  }
}

export function emptyOutputs(): PlcOutputs {
  return {
    conveyorMotor: false,
    diverterPusher: false,
    drainValve: false,
    alarmBeacon: false,
    physicalRelay: false,
    fillValveCmdRaw: 0
  }
}

const SENSOR_ORDER: SensorKey[] = [
  'startBtn',
  'stopBtn',
  'entrySensor',
  'heightSensor',
  'exitSensor',
  'tankHighSwitch'
]

export class PlantPhysics {
  boxes: BoxEntity[] = []
  tankLevelPct = 35
  analogScaleMax: AnalogScaleMode = 27648
  autoSpawn = true
  startBtnPressed = false
  stopBtnPressed = false
  pusherExtension = 0
  beltPhase = 0
  sortedTallCount = 0
  passedNormalCount = 0
  simTimeSec = 0
  faults: FaultConfig = createDefaultFaultConfig()

  private nextBoxId = 1
  private nextSpawnTall = false
  private spawnTimerSec = 0

  constructor(analogScaleMax: AnalogScaleMode = 27648) {
    this.analogScaleMax = analogScaleMax
  }

  setStartButton(pressed: boolean): void {
    this.startBtnPressed = pressed
  }

  setStopButton(pressed: boolean): void {
    this.stopBtnPressed = pressed
  }

  spawnBox(tall: boolean): BoxEntity {
    const box: BoxEntity = {
      id: this.nextBoxId++,
      x: 0.06,
      y: 0,
      tall,
      state: 'on_belt'
    }
    this.boxes.push(box)
    return box
  }

  setAutoSpawn(enabled: boolean): void {
    this.autoSpawn = enabled
  }

  setAnalogScaleMax(scale: AnalogScaleMode): void {
    this.analogScaleMax = scale
  }

  updateFaults(patch: FaultConfigPatch): FaultConfig {
    if (patch.sensorOverrides) {
      this.faults.sensorOverrides = {
        ...this.faults.sensorOverrides,
        ...patch.sensorOverrides
      }
    }
    if (typeof patch.conveyorJam === 'boolean') {
      this.faults.conveyorJam = patch.conveyorJam
    }
    if (typeof patch.diverterJam === 'boolean') {
      this.faults.diverterJam = patch.diverterJam
    }
    if (patch.analogFault) {
      this.faults.analogFault = {
        ...this.faults.analogFault,
        ...patch.analogFault
      }
    }
    if (patch.linkFault) {
      this.faults.linkFault = patch.linkFault
    }
    return this.faults
  }

  reset(): void {
    this.boxes = []
    this.tankLevelPct = 35
    this.startBtnPressed = false
    this.stopBtnPressed = false
    this.pusherExtension = 0
    this.beltPhase = 0
    this.sortedTallCount = 0
    this.passedNormalCount = 0
    this.simTimeSec = 0
    this.spawnTimerSec = 0
    this.nextSpawnTall = false
  }

  computeInputs(): PlantInputs {
    const rawSensors: Record<SensorKey, boolean> = {
      startBtn: this.startBtnPressed,
      stopBtn: this.stopBtnPressed,
      entrySensor: this.boxes.some((b) => b.state === 'on_belt' && b.x >= 0.12 && b.x <= 0.24),
      heightSensor: this.boxes.some((b) => b.state === 'on_belt' && b.tall && b.x >= 0.44 && b.x <= 0.56),
      exitSensor: this.boxes.some((b) => b.state === 'on_belt' && b.x >= 0.82 && b.x <= 0.94),
      tankHighSwitch: this.tankLevelPct >= 85
    }

    const effectiveSensors: Record<SensorKey, boolean> = { ...rawSensors }
    for (const key of SENSOR_ORDER) {
      const mode = this.faults.sensorOverrides[key]
      if (mode === 'stuck_high') effectiveSensors[key] = true
      else if (mode === 'stuck_low') effectiveSensors[key] = false
    }

    const coils = SENSOR_ORDER.map((k) => effectiveSensors[k])

    const baseRaw = (this.tankLevelPct / 100) * this.analogScaleMax
    let tankLevelRaw: number
    switch (this.faults.analogFault.mode) {
      case 'drift': {
        const offset = (this.faults.analogFault.driftOffsetPct / 100) * this.analogScaleMax
        tankLevelRaw = clamp(Math.round(baseRaw + offset), 0, 32767)
        break
      }
      case 'noise': {
        const noise =
          Math.sin(this.simTimeSec * 19.3) * (this.faults.analogFault.noiseAmpPct / 100) * this.analogScaleMax
        tankLevelRaw = clamp(Math.round(baseRaw + noise), 0, 32767)
        break
      }
      case 'spike': {
        tankLevelRaw = clamp(Math.round(this.faults.analogFault.spikeRawValue), 0, 32767)
        break
      }
      default:
        tankLevelRaw = clamp(Math.round(baseRaw), 0, 32767)
        break
    }

    return {
      coils,
      tankLevelRaw,
      rawSensors,
      effectiveSensors
    }
  }

  step(dtSec: number, outputs: PlcOutputs): PlantInputs {
    const dt = clamp(dtSec, 0, 0.25)
    this.simTimeSec += dt

    // 1. Conveyor belt motion & auto-spawning
    if (outputs.conveyorMotor && !this.faults.conveyorJam) {
      this.beltPhase = (this.beltPhase + 0.26 * dt) % 1
      this.spawnTimerSec = Math.max(0, this.spawnTimerSec - dt)
      if (this.autoSpawn && this.spawnTimerSec <= 0 && !this.boxes.some((b) => b.state === 'on_belt' && b.x < 0.28)) {
        this.spawnBox(this.nextSpawnTall)
        this.nextSpawnTall = !this.nextSpawnTall
        this.spawnTimerSec = 2.6
      }

      for (const box of this.boxes) {
        if (box.state === 'on_belt') {
          box.x += 0.26 * dt
          if (box.x >= 0.98) {
            box.state = 'exited'
            this.passedNormalCount++
          }
        }
      }
    }

    // 2. Diverter pusher actuator & chute transfer
    if (outputs.diverterPusher && !this.faults.diverterJam) {
      this.pusherExtension = clamp(this.pusherExtension + dt * 4.5, 0, 1)
      for (const box of this.boxes) {
        if (box.state === 'on_belt' && box.x >= 0.44 && box.x <= 0.60) {
          box.state = 'diverting'
        }
      }
    } else if (!this.faults.diverterJam) {
      this.pusherExtension = clamp(this.pusherExtension - dt * 4.5, 0, 1)
    }

    for (const box of this.boxes) {
      if (box.state === 'diverting') {
        box.y += 1.4 * dt
        if (box.y >= 1.0) {
          box.y = 1.0
          box.state = 'diverted'
          this.sortedTallCount++
        }
      }
    }

    // Prune completed boxes once exited or diverted off chute
    this.boxes = this.boxes.filter((b) => b.state === 'on_belt' || b.state === 'diverting')

    // 3. Tank liquid balance (%QW64 fill valve - drain valve - line consumption)
    const fillFraction = clamp(outputs.fillValveCmdRaw / this.analogScaleMax, 0, 1.25)
    const deltaPct =
      fillFraction * 18 * dt -
      (outputs.drainValve ? 14 * dt : 0) -
      (outputs.conveyorMotor ? 1.5 * dt : 0)
    this.tankLevelPct = clamp(this.tankLevelPct + deltaPct, 0, 100)

    return this.computeInputs()
  }

  getSnapshot(outputs: PlcOutputs): PlantSnapshot {
    return {
      simTimeSec: Number(this.simTimeSec.toFixed(2)),
      boxes: this.boxes.map((b) => ({ ...b })),
      tankLevelPct: Number(this.tankLevelPct.toFixed(2)),
      analogScaleMax: this.analogScaleMax,
      autoSpawn: this.autoSpawn,
      startBtnPressed: this.startBtnPressed,
      stopBtnPressed: this.stopBtnPressed,
      pusherExtension: Number(this.pusherExtension.toFixed(3)),
      beltPhase: Number(this.beltPhase.toFixed(3)),
      sortedTallCount: this.sortedTallCount,
      passedNormalCount: this.passedNormalCount,
      inputs: this.computeInputs(),
      outputs: { ...outputs },
      faults: {
        sensorOverrides: { ...this.faults.sensorOverrides },
        conveyorJam: this.faults.conveyorJam,
        diverterJam: this.faults.diverterJam,
        analogFault: { ...this.faults.analogFault },
        linkFault: this.faults.linkFault
      }
    }
  }
}
