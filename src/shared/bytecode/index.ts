import { LadBlockDefinition, SclBlockDefinition } from '../types/blocks'
import { CpuConfig } from '../types/hardware'
import { TagTable } from '../types/tags'
import { encodeRbc } from './encoder'
import { lowerOb1ToIr, LoweringOptions } from './ladLowering'
import { BytecodeDiagnostic, CompiledProgramMeta, RbcHeader } from './schema'
import { verifyRbc } from './verifier'

export * from './schema'
export * from './sha256'
export * from './addressResolver'
export * from './ladLowering'
export * from './encoder'
export * from './verifier'

export interface CompileRbcResult {
  ok: boolean
  bytes?: Uint8Array
  header?: RbcHeader
  meta?: CompiledProgramMeta
  diagnostics: BytecodeDiagnostic[]
}

export function compileOb1ToRbc(
  ob1: LadBlockDefinition,
  tagTables: TagTable[],
  options: LoweringOptions = {}
): CompileRbcResult {
  const lowered = lowerOb1ToIr(ob1, tagTables, options)
  if (!lowered.ok || !lowered.meta) {
    return { ok: false, diagnostics: lowered.diagnostics }
  }

  const bytes = encodeRbc(lowered.ops, lowered.meta)
  const verified = verifyRbc(bytes)
  if (!verified.valid) {
    return {
      ok: false,
      diagnostics: [
        ...lowered.diagnostics,
        ...verified.errors.map(
          (message): BytecodeDiagnostic => ({
            severity: 'Error',
            code: 'ERR_BYTECODE_VERIFY',
            message
          })
        )
      ]
    }
  }

  return {
    ok: true,
    bytes,
    header: verified.header,
    meta: lowered.meta,
    diagnostics: lowered.diagnostics
  }
}

export function compileProjectForTarget(params: {
  ladBlocks: LadBlockDefinition[]
  sclBlocks?: SclBlockDefinition[]
  tagTables: TagTable[]
  hardware?: CpuConfig
  scanCycleMs?: number
}): CompileRbcResult {
  const { ladBlocks, sclBlocks, tagTables, hardware } = params
  const ob1 =
    ladBlocks.find(
      (b) =>
        b.blockType === 'OB' &&
        (b.blockNumber === 1 || /^OB1\b/i.test(b.name) || /^Main$/i.test(b.name) || /^OB1/i.test(b.fileName))
    ) || ladBlocks.find((b) => b.blockType === 'OB')

  if (!ob1) {
    return {
      ok: false,
      diagnostics: [
        {
          severity: 'Error',
          code: 'ERR_NO_OB1',
          message: 'No LAD Organization Block (OB1) found to compile for Tinker SoftPLC.'
        }
      ]
    }
  }

  const scanCycleMs =
    params.scanCycleMs !== undefined
      ? params.scanCycleMs
      : hardware?.general.minCycleTimeEnabled
        ? Math.max(5, Math.min(100, Math.round(hardware.general.minCycleTimeMs)))
        : 10

  const watchdogMs = Math.max(20, Math.min(5000, Math.round(hardware?.general.cycleWatchdogTimeMs ?? 150)))

  const result = compileOb1ToRbc(ob1, tagTables, {
    scanCycleMs,
    watchdogMs,
    hardware
  })

  if (sclBlocks && sclBlocks.length > 0) {
    const hasSclOb = sclBlocks.some((b) => b.blockType === 'OB')
    if (hasSclOb) {
      return {
        ok: false,
        diagnostics: [
          {
            severity: 'Error',
            code: 'ERR_HYBRID_SCL_UNSUPPORTED',
            message: 'Tinker SoftPLC v1 does not support SCL Organization Blocks (OB).'
          },
          ...result.diagnostics
        ]
      }
    }
    return {
      ...result,
      diagnostics: [
        ...result.diagnostics,
        {
          severity: 'Warning',
          code: 'WARN_UNUSED_SCL_BLOCKS_SKIPPED',
          message: `Tinker SoftPLC v1 compiles OB1 LAD only; ${sclBlocks.length} auxiliary SCL block(s) are not included in .rbc.`
        }
      ]
    }
  }

  return result
}
