import { CpuProfile, CPU_TINKER_SOFTPLC_PROFILE } from '../constants/cpuProfiles'
import { parseS7Address } from '../constants/s7rules'
import { parseS7Time } from '../s7/time'
import { TagDefinition, TagTable } from '../types/tags'
import { Addr4, BytecodeDiagnostic, MemoryArea } from './schema'

export type ValueKind = 'BOOL' | 'I16' | 'U16' | 'I32' | 'F32'

export interface ResolvedMemoryRef {
  kind: 'memory'
  addr: Addr4
  valueKind: ValueKind
  rawAddress: string
  dataType?: string
}

export interface ResolvedInstanceRef {
  kind: 'timer_q' | 'timer_et' | 'counter_qu' | 'counter_qd' | 'counter_cv'
  instanceName: string
}

export interface ResolvedLiteral {
  kind: 'literal'
  valueKind: 'BOOL' | 'I32' | 'F32'
  value: number | boolean
}

export type ResolvedOperand = ResolvedMemoryRef | ResolvedInstanceRef | ResolvedLiteral

export interface TagIndex {
  byName: Map<string, TagDefinition>
  byAddress: Map<string, TagDefinition>
}

export function buildTagIndex(tagTables: TagTable[]): TagIndex {
  const byName = new Map<string, TagDefinition>()
  const byAddress = new Map<string, TagDefinition>()
  for (const tbl of tagTables) {
    for (const tag of tbl.tags || []) {
      if (tag.name) byName.set(tag.name.trim().toLowerCase(), tag)
      if (tag.address) {
        const norm = normalizeS7AddrString(tag.address)
        byAddress.set(norm, tag)
      }
    }
  }
  return { byName, byAddress }
}

function normalizeS7AddrString(addr: string): string {
  const upper = addr.trim().toUpperCase()
  return upper.startsWith('%') ? upper : `%${upper}`
}

function areaFromS7(area: 'I' | 'Q' | 'M'): MemoryArea {
  if (area === 'I') return MemoryArea.I
  if (area === 'Q') return MemoryArea.Q
  return MemoryArea.M
}

export function dataTypeToValueKind(dataType: string | undefined, sizeCategory: 'BIT' | 'BYTE' | 'WORD' | 'DWORD'): ValueKind {
  const upper = (dataType || '').trim().toUpperCase()
  if (sizeCategory === 'BIT' || upper === 'BOOL') return 'BOOL'
  if (upper === 'REAL' || upper === 'LREAL') return 'F32'
  if (upper === 'INT' || upper === 'SINT') return 'I16'
  if (upper === 'WORD' || upper === 'UINT' || upper === 'USINT' || upper === 'BYTE') return 'U16'
  if (upper === 'DINT' || upper === 'DWORD' || upper === 'UDINT' || upper === 'TIME') return 'I32'
  if (sizeCategory === 'WORD') return 'U16'
  return 'I32'
}

export function resolveMemoryAddress(
  rawInput: string,
  access: 'read' | 'write',
  tagIndex: TagIndex,
  profile: CpuProfile = CPU_TINKER_SOFTPLC_PROFILE
): { ref?: ResolvedMemoryRef; error?: BytecodeDiagnostic } {
  const trimmed = (rawInput || '').trim()
  const quoted = trimmed.startsWith('"')
  const clean = trimmed.replace(/^"+|"+$/g, '').trim()

  if (!clean || clean === '???' || clean.includes('???')) {
    return {
      error: {
        severity: 'Error',
        code: 'ERR_UNASSIGNED_OPERAND',
        message: `Unassigned operand '${rawInput || ''}'.`
      }
    }
  }

  // Prefer tag lookup when quoted or matching a symbol name (matching PlcRuntimeEngine).
  let addrStr = clean
  let declaredType: string | undefined
  const tagByName = tagIndex.byName.get(clean.toLowerCase())
  if (tagByName) {
    addrStr = tagByName.address
    declaredType = tagByName.dataType
  } else if (quoted) {
    return {
      error: {
        severity: 'Error',
        code: 'ERR_UNKNOWN_SYMBOL',
        message: `Unknown global symbol '${clean}'.`
      }
    }
  }

  const parsed = parseS7Address(addrStr)
  if (!parsed.isValid) {
    return {
      error: {
        severity: 'Error',
        code: 'ERR_INVALID_ADDRESS',
        message: `Cannot resolve operand '${rawInput}' to a valid S7 address.`
      }
    }
  }

  if (!declaredType) {
    const byAddr = tagIndex.byAddress.get(normalizeS7AddrString(parsed.raw))
    if (byAddr?.dataType) declaredType = byAddr.dataType
  }

  if (parsed.area === 'DB') {
    return {
      error: {
        severity: 'Error',
        code: 'ERR_DB_NOT_SUPPORTED_IN_V1',
        message: `DataBlock address '${parsed.raw}' is not supported in Tinker SoftPLC v1.`
      }
    }
  }

  const memArea = areaFromS7(parsed.area)
  if (access === 'write' && memArea === MemoryArea.I) {
    return {
      error: {
        severity: 'Error',
        code: 'ERR_READONLY_INPUT_WRITE',
        message: `Cannot write to read-only input address '${parsed.raw}'.`
      }
    }
  }

  const byteOffset = parsed.byteAddress
  const bitOffset = parsed.bitAddress ?? 0

  if (memArea === MemoryArea.I || memArea === MemoryArea.Q) {
    const maxBytes = memArea === MemoryArea.I ? profile.inputBytes : profile.outputBytes
    if (parsed.sizeCategory === 'BIT') {
      if (byteOffset >= 8 && byteOffset < 64) {
        return {
          error: {
            severity: 'Error',
            code: 'ERR_UNMAPPED_IO_GAP',
            message: `Address '${parsed.raw}' falls in unmapped I/O gap (%${parsed.area}8..%${parsed.area}63). Digital I/O is %${parsed.area}0..7.`
          }
        }
      }
      if (byteOffset >= maxBytes || byteOffset > 7) {
        return {
          error: {
            severity: 'Error',
            code: 'ERR_ADDRESS_OUT_OF_RANGE',
            message: `Bit address '${parsed.raw}' is outside Tinker SoftPLC digital range (%${parsed.area}0.0..%${parsed.area}7.7).`
          }
        }
      }
    } else if (parsed.sizeCategory === 'WORD') {
      if (byteOffset >= 8 && byteOffset < 64) {
        return {
          error: {
            severity: 'Error',
            code: 'ERR_UNMAPPED_IO_GAP',
            message: `Word address '${parsed.raw}' falls in unmapped I/O gap. Analog channels start at %${parsed.area}W64.`
          }
        }
      }
      if (byteOffset < 64 || byteOffset % 2 !== 0 || byteOffset + 2 > maxBytes) {
        return {
          error: {
            severity: 'Error',
            code: 'ERR_INVALID_IO_WORD_ADDRESS',
            message: `Word address '${parsed.raw}' must be an even analog channel in %${parsed.area}W64..%${parsed.area}W${maxBytes - 2}.`
          }
        }
      }
    } else {
      return {
        error: {
          severity: 'Error',
          code: 'ERR_UNSUPPORTED_IO_WIDTH',
          message: `Address '${parsed.raw}' width (${parsed.sizeCategory}) is not supported on I/Q in Tinker SoftPLC v1 (use BIT or WORD).`
        }
      }
    }
  } else {
    // Merker area
    if (parsed.sizeCategory === 'BYTE') {
      return {
        error: {
          severity: 'Error',
          code: 'ERR_UNSUPPORTED_WIDTH',
          message: `Byte-wide address '${parsed.raw}' is not supported in bytecode v1 (use BOOL, WORD, or DWORD).`
        }
      }
    }
    const width = parsed.sizeCategory === 'BIT' ? 1 : parsed.sizeCategory === 'WORD' ? 2 : 4
    if (byteOffset + width > profile.merkerBytes) {
      return {
        error: {
          severity: 'Error',
          code: 'ERR_ADDRESS_OUT_OF_RANGE',
          message: `Address '${parsed.raw}' exceeds Merker memory size (${profile.merkerBytes} bytes).`
        }
      }
    }
    const valueKind = dataTypeToValueKind(declaredType, parsed.sizeCategory)
    if (valueKind === 'F32' && parsed.sizeCategory !== 'DWORD') {
      return {
        error: {
          severity: 'Error',
          code: 'ERR_TYPE_WIDTH_MISMATCH',
          message: `REAL tag at '${parsed.raw}' requires a 32-bit DWORD address (%MD...).`
        }
      }
    }
  }

  const valueKind = dataTypeToValueKind(declaredType, parsed.sizeCategory)
  return {
    ref: {
      kind: 'memory',
      addr: {
        area: memArea,
        byteOffset,
        bitOffset: parsed.sizeCategory === 'BIT' ? bitOffset : 0
      },
      valueKind,
      rawAddress: parsed.raw,
      dataType: declaredType
    }
  }
}

function parseS7Literal(clean: string): ResolvedLiteral | null {
  const upper = clean.toUpperCase()
  if (upper === 'TRUE' || upper === 'BOOL#TRUE' || upper === 'BOOL#1') {
    return { kind: 'literal', valueKind: 'BOOL', value: true }
  }
  if (upper === 'FALSE' || upper === 'BOOL#FALSE' || upper === 'BOOL#0') {
    return { kind: 'literal', valueKind: 'BOOL', value: false }
  }

  const timeMs = parseS7Time(clean)
  if (timeMs !== null) {
    return { kind: 'literal', valueKind: 'I32', value: Math.round(timeMs) }
  }

  const typedMatch = clean.match(/^(SINT|USINT|BYTE|INT|UINT|WORD|DINT|UDINT|DWORD|REAL|LREAL)#(.+)$/i)
  const typePrefix = typedMatch ? typedMatch[1].toUpperCase() : undefined
  const body = typedMatch ? typedMatch[2].trim() : clean

  if (typePrefix === 'REAL' || typePrefix === 'LREAL') {
    const f = Number(body.replace(/_/g, ''))
    if (!Number.isFinite(f)) return null
    return { kind: 'literal', valueKind: 'F32', value: f }
  }

  const radixMatch = body.match(/^(-?)(16|8|2)#([0-9A-Fa-f_]+)$/)
  if (radixMatch) {
    const sign = radixMatch[1] === '-' ? -1 : 1
    const base = parseInt(radixMatch[2], 10)
    const digits = radixMatch[3].replace(/_/g, '')
    const validDigits = base === 16 ? /^[0-9A-Fa-f]+$/ : base === 8 ? /^[0-7]+$/ : /^[01]+$/
    if (!digits || !validDigits.test(digits)) return null
    const parsed = parseInt(digits, base)
    if (!Number.isFinite(parsed)) return null
    return { kind: 'literal', valueKind: 'I32', value: (sign * parsed) | 0 }
  }

  const normalizedNum = body.replace(/_/g, '')
  if (/^-?\d+$/.test(normalizedNum)) {
    return { kind: 'literal', valueKind: 'I32', value: parseInt(normalizedNum, 10) | 0 }
  }
  if (/^-?\d+\.\d+$/.test(normalizedNum)) {
    return { kind: 'literal', valueKind: 'F32', value: Number(normalizedNum) }
  }

  return null
}

export function resolveReadOperand(
  rawInput: string,
  tagIndex: TagIndex,
  timerNames: Set<string>,
  counterNames: Set<string>,
  profile: CpuProfile = CPU_TINKER_SOFTPLC_PROFILE
): { operand?: ResolvedOperand; error?: BytecodeDiagnostic } {
  const trimmed = (rawInput || '').trim()
  const clean = trimmed.replace(/^"+|"+$/g, '').trim()

  if (!clean || clean === '???') {
    return {
      error: {
        severity: 'Error',
        code: 'ERR_UNASSIGNED_OPERAND',
        message: `Unassigned operand '${rawInput || ''}'.`
      }
    }
  }

  const lit = parseS7Literal(clean)
  if (lit) return { operand: lit }

  const upper = clean.toUpperCase()

  // Timer / Counter instance member refs: e.g. T1.Q, "Timer_1".ET, C1.QU, C1.QD, C1.CV
  const memberMatch = clean.match(/^"?([A-Za-z0-9_]+)"?\.(Q|ET|QU|QD|CV)$/i)
  if (memberMatch) {
    const inst = memberMatch[1].toUpperCase()
    const field = memberMatch[2].toUpperCase()
    if (field === 'ET' && timerNames.has(inst)) {
      return { operand: { kind: 'timer_et', instanceName: inst } }
    }
    if (field === 'Q' && timerNames.has(inst)) {
      return { operand: { kind: 'timer_q', instanceName: inst } }
    }
    if ((field === 'QU' || field === 'Q') && counterNames.has(inst)) {
      return { operand: { kind: 'counter_qu', instanceName: inst } }
    }
    if (field === 'QD' && counterNames.has(inst)) {
      return { operand: { kind: 'counter_qd', instanceName: inst } }
    }
    if (field === 'CV' && counterNames.has(inst)) {
      return { operand: { kind: 'counter_cv', instanceName: inst } }
    }
    return {
      error: {
        severity: 'Error',
        code: 'ERR_UNKNOWN_INSTANCE_MEMBER',
        message: `Unknown or uninstantiated timer/counter member '${clean}'.`
      }
    }
  }

  // Bare timer/counter name (e.g. T1, C1)
  if (timerNames.has(upper)) {
    return { operand: { kind: 'timer_q', instanceName: upper } }
  }
  if (counterNames.has(upper)) {
    return { operand: { kind: 'counter_qu', instanceName: upper } }
  }

  const mem = resolveMemoryAddress(rawInput, 'read', tagIndex, profile)
  if (mem.error) return { error: mem.error }
  return { operand: mem.ref }
}
