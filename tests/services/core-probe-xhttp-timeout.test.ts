/**
 * XHTTP 节点测速超时放宽：避免经 Cloudflare Worker / 优选 IP 的慢 XHTTP 节点被 5s 基础超时误判 dead。
 */
import { describe, it, expect } from 'vitest';
import {
  CORE_PROBE_TIMEOUT_MS,
  CORE_PROBE_XHTTP_TIMEOUT_MS,
  resolveCoreProbeTimeoutMs,
} from '@/services/core-probe.service';
import type { Node } from '@/models/node';

const mk = (transportType?: string): Node =>
  ({
    id: 'n1',
    name: 'n1',
    protocol: 'vless',
    server: '104.17.22.231',
    port: 443,
    uuid: 'u',
    tls: true,
    allowed: true,
    transport: transportType ? { type: transportType } : undefined,
  } as unknown as Node);

describe('resolveCoreProbeTimeoutMs', () => {
  it('xhttp 节点至少使用 10s 超时', () => {
    expect(CORE_PROBE_XHTTP_TIMEOUT_MS).toBe(10000);
    expect(resolveCoreProbeTimeoutMs(mk('xhttp'), CORE_PROBE_TIMEOUT_MS)).toBe(10000);
  });

  it('ws/tcp 节点沿用基础 5s 超时', () => {
    expect(resolveCoreProbeTimeoutMs(mk('ws'), CORE_PROBE_TIMEOUT_MS)).toBe(5000);
    expect(resolveCoreProbeTimeoutMs(mk(), CORE_PROBE_TIMEOUT_MS)).toBe(5000);
  });

  it('用户设置的基础超时更大时保留更大值', () => {
    expect(resolveCoreProbeTimeoutMs(mk('xhttp'), 15000)).toBe(15000);
    expect(resolveCoreProbeTimeoutMs(mk('ws'), 15000)).toBe(15000);
  });
});
