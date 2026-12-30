import { describe, expect, it } from 'vitest';
import { toast, useToastStore } from '../components/Toast';
import {
  buildConnectionErrorReport,
  cleanConnectionErrorDetail,
  coerceConnectionDiagnostic,
  extractConnectionDiagnostic,
  formatConnectionFailureToast,
} from './errorPresentation';

describe('Connection Error Presentation & Structured Toast', () => {
  it('strips noisy error code brackets and redundant connection failed prefix', () => {
    expect(
      cleanConnectionErrorDetail(
        '[CONNECTION_FAILED] connection failed: pool timed out while waiting for an open connection',
      ),
    ).toBe('pool timed out while waiting for an open connection');

    expect(
      cleanConnectionErrorDetail(
        'connection failed: pool timed out while waiting for an open connection',
      ),
    ).toBe('pool timed out while waiting for an open connection');

    expect(cleanConnectionErrorDetail('  access denied for user root  ')).toBe(
      'access denied for user root',
    );
  });

  it('extracts structured ConnectionDiagnosticDto from Tauri ApiError details', () => {
    const tauriErr = {
      code: 'CONNECTION_FAILED',
      message: 'connection failed: pool timed out while waiting for an open connection',
      requestId: 'req-123',
      details: {
        category: 'timeout',
        code: 'CONNECTION_FAILED',
        stage: 'reconnect',
        summary: '连接超时',
        detail: 'connection failed: pool timed out while waiting for an open connection',
        suggestions: ['检查网络连通性、安全组/防火墙策略'],
        retryable: true,
      },
    };

    const diag = extractConnectionDiagnostic(tauriErr);
    expect(diag).not.toBeNull();
    expect(diag?.summary).toBe('连接超时');
    expect(diag?.suggestions).toEqual(['检查网络连通性、安全组/防火墙策略']);

    const payload = formatConnectionFailureToast({
      conn: {
        name: 'mysql:rivet_test',
        engine: 'mysql',
        host: '127.0.0.1',
        port: 3306,
        database: 'rivet_test',
      },
      wasClosed: true,
      err: tauriErr,
    });

    expect(payload.title).toBe('连接超时');
    expect(payload.badge).toBe('mysql:rivet_test');
    expect(payload.description).toBe('pool timed out while waiting for an open connection');
    expect(payload.copyText).toContain('连接: mysql:rivet_test (127.0.0.1:3306 / rivet_test)');
    expect(payload.copyText).toContain('错误码: CONNECTION_FAILED');
  });

  it('falls back cleanly when error lacks structured details', () => {
    const diag = coerceConnectionDiagnostic(new Error('tcp connection refused on port 3306'));
    expect(diag.summary).toBe('目标端口拒绝连接');
    expect(diag.detail).toBe('tcp connection refused on port 3306');

    const report = buildConnectionErrorReport(
      { name: 'local-sqlite', engine: 'sqlite', database: '/tmp/app.db' },
      diag,
    );
    expect(report).toContain('连接: local-sqlite (/tmp/app.db)');
    expect(report).toContain('原因: 目标端口拒绝连接');
  });

  it('supports both plain string and structured toast notifications in store', () => {
    useToastStore.setState({ items: [] });

    const id1 = toast.success('已连接「mysql:rivet_test」');
    const id2 = toast.error({
      title: '连接超时',
      badge: 'mysql:rivet_test',
      description: 'pool timed out while waiting for an open connection',
      copyText: 'raw report',
      actions: [{ label: '重试', primary: true, onClick: () => {} }],
    });

    const items = useToastStore.getState().items;
    expect(items).toHaveLength(2);
    expect(items[0]?.id).toBe(id1);
    expect(items[0]?.message).toBe('已连接「mysql:rivet_test」');
    expect(items[0]?.title).toBeUndefined();

    expect(items[1]?.id).toBe(id2);
    expect(items[1]?.title).toBe('连接超时');
    expect(items[1]?.badge).toBe('mysql:rivet_test');
    expect(items[1]?.description).toBe('pool timed out while waiting for an open connection');
    expect(items[1]?.actions).toHaveLength(1);

    useToastStore.getState().dismiss(id2);
    expect(useToastStore.getState().items).toHaveLength(1);
    useToastStore.setState({ items: [] });
  });
});
