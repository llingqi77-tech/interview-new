import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  getSettings,
  saveSettings,
  importModels,
  SettingsAuthError,
  type SettingsEntry,
  type SettingsField,
  type SettingsScope,
  type SettingsSnapshot,
} from '../settings';
import {
  LLM_PROVIDERS,
  detectLlmProviderId,
  providerFallbackModels,
  resolveLlmProvider,
} from '../data/llmProviders';

/**
 * 服务端密钥配置面板（用户配置弹窗 / 管理后台共用一个实现）
 *
 * public：只加载 LLM 文本与语音，支付宝 / 数据库 / 安全分组不会从服务端返回。
 * admin：/admin 页面使用，加载全部分组；未授权时服务端 403，这里显示令牌输入。
 * 密钥永不回显明文：已配置的项只显示掩码（如 sk-a••••••9f2c），输入框留空表示"不改"。
 */

interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
  /** public = 用户配置页（LLM / 语音）；admin = 管理后台（含支付宝 / 数据库 / 安全） */
  scope?: SettingsScope;
  /** page = 嵌在 /admin 页面里，不渲染弹窗遮罩 */
  variant?: 'modal' | 'page';
}

const TOKEN_STORAGE_KEY = 'lgd.settings.token';

function readStoredToken(): string {
  try {
    return sessionStorage.getItem(TOKEN_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

function storeToken(token: string): void {
  try {
    if (token) sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
    else sessionStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // 隐私模式下 sessionStorage 可能不可用，忽略
  }
}

function sourceLabel(entry: SettingsEntry | undefined): string {
  if (!entry || !entry.configured) return '未配置';
  return entry.source === 'runtime' ? '已配置 · 页面' : '已配置 · 环境变量';
}

const SettingsModal: React.FC<SettingsModalProps> = (props) => {
  const { open, onClose, variant = 'modal' } = props;
  const scope: SettingsScope = props.scope ?? 'public';
  const isPage = variant === 'page';
  const [snapshot, setSnapshot] = useState<SettingsSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeGroupId, setActiveGroupId] = useState<string>('llm');
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [authTokenRequired, setAuthTokenRequired] = useState(false);
  const [token, setToken] = useState<string>(() => readStoredToken());
  const [tokenInput, setTokenInput] = useState('');
  const [importing, setImporting] = useState(false);
  const [importNote, setImportNote] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [models, setModels] = useState<string[]>([]);

  const load = useCallback(
    async (withToken?: string) => {
      setLoading(true);
      setError(null);
      setAuthError(null);
      try {
        const data = await getSettings(withToken ?? token, scope);
        if (!data) {
          setError('设置接口无响应（/api/settings）');
          return;
        }
        setSnapshot(data);
        setAuthTokenRequired(data.tokenRequired);
        // 模型下拉的候选：已保存的模型 + 该厂商的离线兜底（导入成功后再覆盖成真实列表）
        const savedModel = data.entries.DEEPSEEK_MODEL?.preview?.trim() ?? '';
        const savedProvider =
          data.entries.LLM_PROVIDER?.preview?.trim() ||
          detectLlmProviderId(data.entries.DEEPSEEK_BASE_URL?.preview ?? '');
        setModels(
          [...new Set([savedModel, ...providerFallbackModels(savedProvider)].filter(Boolean))]
        );
        if (data.groups.length > 0 && !data.groups.some((group) => group.id === activeGroupId)) {
          setActiveGroupId(data.groups[0].id);
        }
      } catch (err: unknown) {
        if (err instanceof SettingsAuthError) {
          setAuthError(err.message);
          setAuthTokenRequired(err.tokenRequired);
          setSnapshot(null);
          return;
        }
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    // activeGroupId 只用于兜底切换，不参与请求
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [token, scope]
  );

  useEffect(() => {
    if (!open) return;
    setDrafts({});
    setNotice(null);
    setImportNote(null);
    void load();
  }, [open, load]);

  const activeGroup = useMemo(
    () => snapshot?.groups.find((group) => group.id === activeGroupId) ?? snapshot?.groups[0] ?? null,
    [snapshot, activeGroupId]
  );

  const database = snapshot?.database ?? null;
  const databaseSourceLabel =
    database?.source === 'runtime' ? '运行时配置文件' : database?.source === 'env' ? '环境变量' : '未配置';

  const dirtyKeys = useMemo(() => Object.keys(drafts), [drafts]);
  const needsToken = Boolean(authError) || Boolean(snapshot?.tokenRequired && !snapshot.authorized);
  const authMessage = authError ?? snapshot?.authReason ?? '需要管理令牌';
  // The admin page must always provide a way to enter a token. If the server has
  // SETTINGS_ADMIN_TOKEN configured, the field verifies it; if not, this input
  // makes the missing server-side prerequisite explicit instead of hiding it.
  const showTokenInput = scope === 'admin' && (authTokenRequired || Boolean(snapshot?.tokenRequired) || Boolean(authError));

  /** 草稿优先，其次已保存值（非密钥项的 preview 就是原值） */
  const valueOf = (key: string) => drafts[key] ?? snapshot?.entries[key]?.preview ?? '';
  const providerId =
    valueOf('LLM_PROVIDER') || (valueOf('DEEPSEEK_BASE_URL') ? detectLlmProviderId(valueOf('DEEPSEEK_BASE_URL')) : '');
  const currentModel = valueOf('DEEPSEEK_MODEL');
  const activeProvider = resolveLlmProvider(providerId);
  const modelOptions = useMemo(() => {
    const list = [...models];
    if (currentModel && !list.includes(currentModel)) list.unshift(currentModel);
    return list;
  }, [models, currentModel]);

  if (!open) return null;

  const setDraft = (key: string, value: string) => {
    setDrafts((prev) => ({ ...prev, [key]: value }));
    setNotice(null);
  };

  const clearDraft = (key: string) => {
    setDrafts((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const handleSave = async () => {
    if (dirtyKeys.length === 0) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const result = await saveSettings(drafts, token, scope);
      setSnapshot((prev) => (prev ? { ...prev, entries: result.entries } : prev));
      setDrafts({});
      setNotice(
        result.changed.length > 0
          ? `已保存 ${result.changed.length} 项：${result.changed.join('、')}`
          : '没有变化'
      );
      // 刚设置了设置页令牌：立刻用它，否则下一次请求会被 403
      const newToken = drafts.SETTINGS_ADMIN_TOKEN;
      if (newToken) {
        setToken(newToken);
        storeToken(newToken);
        setTokenInput('');
      }
    } catch (err: unknown) {
      if (err instanceof SettingsAuthError) {
        setAuthError(err.message);
        setAuthTokenRequired(err.tokenRequired);
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleTokenSubmit = async () => {
    const value = tokenInput.trim();
    if (!value) return;
    setToken(value);
    storeToken(value);
    setTokenInput('');
    await load(value);
  };

  /** 换厂商：自动填 base URL + 该厂商的兜底模型，清掉上一家的导入结果 */
  const handleProviderChange = (id: string) => {
    setDraft('LLM_PROVIDER', id);
    const picked = resolveLlmProvider(id);
    if (picked?.baseUrl) setDraft('DEEPSEEK_BASE_URL', picked.baseUrl);
    setModels(picked?.models ?? []);
    setImportNote(null);
  };

  /**
   * 导入模型：把草稿 baseUrl / key 交给服务端打一次厂商 GET /models。
   * 不保存也能用 —— 先看清这家到底有哪些模型，再决定存不存。
   */
  const handleImportModels = async () => {
    setImporting(true);
    setImportNote(null);
    try {
      const result = await importModels(
        {
          baseUrl: drafts.DEEPSEEK_BASE_URL || snapshot?.entries.DEEPSEEK_BASE_URL?.preview || undefined,
          apiKey: drafts.DEEPSEEK_API_KEY || undefined,
          provider: providerId || undefined,
        },
        token
      );
      const list = result.models.length > 0 ? result.models : result.fallbackModels;
      setModels(list);
      if (result.ok) {
        setImportNote({ tone: 'ok', text: `导入 ${result.models.length} 个模型 · ${result.latencyMs}ms` });
        if (list.length > 0 && !list.includes(currentModel)) setDraft('DEEPSEEK_MODEL', list[0]);
      } else {
        setImportNote({ tone: 'error', text: result.error ?? '导入失败' });
      }
    } catch (err: unknown) {
      setImportNote({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setImporting(false);
    }
  };

  const renderField = (field: SettingsField) => {
    const entry = snapshot?.entries[field.key];
    const dirty = Object.prototype.hasOwnProperty.call(drafts, field.key);
    const value = drafts[field.key] ?? '';
    const configured = entry?.configured ?? false;

    return (
      <div key={field.key} className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <label className="text-xs text-ink flex items-center gap-2 min-w-0">
            <span className="truncate">{field.label}</span>
            <code className="text-xs text-muted truncate">{field.key}</code>
          </label>
          <span
            className={`glass-chip text-xs px-2 py-0.5 shrink-0 ${
              configured ? 'badge-success' : 'badge-warning'
            }`}
          >
            {sourceLabel(entry)}
          </span>
        </div>

        {field.hint && <p className="text-xs text-muted leading-snug">{field.hint}</p>}

        <div className="flex items-center gap-2">
          <input
            className="glass-input flex-1 px-3 py-2 text-sm font-mono"
            type={field.secret ? 'password' : 'text'}
            value={value}
            onChange={(event) => setDraft(field.key, event.target.value)}
            placeholder={entry?.preview ?? field.placeholder ?? '未配置'}
            autoComplete="off"
            spellCheck={false}
          />
          {dirty ? (
            <button
              type="button"
              onClick={() => clearDraft(field.key)}
              className="glass-btn-ghost text-xs px-2 py-1 shrink-0"
              title="撤销这次修改"
            >
              撤销
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setDraft(field.key, '')}
              className="glass-btn-ghost text-xs px-2 py-1 shrink-0"
              title="清除页面配置，回落到 .env.local"
              disabled={!configured || entry?.source !== 'runtime'}
            >
              清除
            </button>
          )}
        </div>

        {dirty && (
          <p className="text-xs text-brand/80">
            {value === '' ? '将清除页面配置，回落到环境变量' : '待保存'}
          </p>
        )}
      </div>
    );
  };

  return (
    <div
      className={isPage ? 'w-full' : 'glass-modal-backdrop'}
      onClick={isPage ? undefined : onClose}
      role="presentation"
    >
      <div
        className={
          isPage
            ? 'glass-panel p-5 md:p-6 w-full max-h-[calc(100vh-12rem)] flex flex-col settings-modal'
            : 'glass-modal p-5 md:p-6 max-w-3xl w-full mx-4 max-h-[92vh] flex flex-col settings-modal'
        }
        onClick={isPage ? undefined : (event) => event.stopPropagation()}
        role={isPage ? 'region' : 'dialog'}
        aria-modal={isPage ? undefined : true}
        aria-label="服务端配置"
      >
        <div className="config-header flex items-start justify-between mb-3 shrink-0">
          <div>
            <h2 className="text-lg font-semibold text-ink">
              {scope === 'admin' ? '服务端配置（管理员）' : '服务端配置'}
            </h2>
            <p className="text-xs text-muted mt-1">
              {scope === 'admin' ? (
                <span>支付宝 / 数据库 / 安全配置仅在此页可改，用户配置页不可见。</span>
              ) : (
                <span>仅 LLM 文本与语音；支付与部署配置由管理员维护。</span>
              )}
            </p>
            <p className="text-xs text-muted mt-1">
              <span title={snapshot?.configFile ?? undefined}>
                填完即生效，写入 {(snapshot?.configFile ?? '.runtime-config.json').split(/[\\/]/).pop()}，无需重启
              </span>
            </p>
          </div>
          <button onClick={onClose} className="glass-btn-ghost text-sm px-2 py-1" aria-label="关闭">
            ✕
          </button>
        </div>

        {snapshot && !snapshot.writable && (
          <div className="glass-chip badge-warning text-xs px-3 py-2 mb-3 block shrink-0">
            {snapshot.reason ?? '当前环境不可写'}
          </div>
        )}

        {needsToken && (
          <div className="glass-chip badge-warning text-xs px-3 py-2 mb-3 block shrink-0 space-y-2">
            <div>{authMessage}</div>
            {showTokenInput ? (
              <div className="flex items-center gap-2">
                <input
                  className="glass-input flex-1 px-3 py-1.5 text-xs font-mono"
                  type="password"
                  value={tokenInput}
                  onChange={(event) => setTokenInput(event.target.value)}
                  placeholder="SETTINGS_ADMIN_TOKEN"
                  autoComplete="off"
                />
                <button
                  type="button"
                  onClick={handleTokenSubmit}
                  className="glass-btn text-xs px-2 py-1 shrink-0"
                >
                  验证
                </button>
              </div>
            ) : (
              <div>请输入部署环境中已配置的 SETTINGS_ADMIN_TOKEN。若尚未配置，需要先由部署管理员在服务器环境变量中设置；这里仅用于验证，不会在网页创建服务器令牌。</div>
            )}
          </div>
        )}

        {error && (
          <div className="glass-chip badge-danger text-xs px-3 py-2 mb-3 block shrink-0">{error}</div>
        )}
        {notice && (
          <div className="glass-chip badge-success text-xs px-3 py-2 mb-3 block shrink-0">{notice}</div>
        )}

        {loading && !snapshot && <p className="text-sm text-muted py-10 text-center">加载中…</p>}

        {snapshot && (
          <div className="flex-1 min-h-0 flex flex-col md:flex-row gap-4">
            <div className="config-nav flex md:flex-col gap-1.5 overflow-x-auto md:overflow-visible shrink-0 md:w-36 scrollbar-hide">
              {snapshot.groups.map((group) => {
                const active = group.id === activeGroup?.id;
                const missing = group.fields.filter(
                  (field) => field.secret && !snapshot.entries[field.key]?.configured
                ).length;
                return (
                  <button
                    key={group.id}
                    type="button"
                    onClick={() => setActiveGroupId(group.id)}
                    aria-current={active ? 'page' : undefined}
                    className={`text-left text-xs px-3 py-2 whitespace-nowrap transition-colors ${
                      active ? 'glass-selected text-ink' : 'text-muted hover:text-ink'
                    }`}
                  >
                    {group.title}
                    {missing > 0 && <span className="ml-1 text-xs text-warning">·{missing}</span>}
                  </button>
                );
              })}
            </div>

            <div className="config-body flex-1 min-h-0 overflow-y-auto glass-scroll pr-1 pb-2 space-y-3">
              {activeGroup && (
                <>
                  <p className="text-xs text-muted leading-relaxed">{activeGroup.description}</p>
                  {activeGroup.readOnly ? (
                    <div className="space-y-3">
                      {database && !database.configured && (
                        <p className="glass-chip badge-warning text-xs px-3 py-2 block">
                          服务端未配置 DATABASE_URL；数据库不可用，落库接口返回 503。
                        </p>
                      )}
                      <dl className="glass-panel overflow-hidden text-sm">
                        {[
                          ['主机', database?.host],
                          ['端口', database?.port != null ? String(database.port) : null],
                          ['数据库', database?.database],
                          ['SSL 模式', database?.sslMode],
                          ['来源', database ? databaseSourceLabel : null],
                        ].map(([label, value]) => (
                          <div
                            key={label}
                            className="flex items-center justify-between gap-3 px-3 py-2 border-b border-line last:border-b-0"
                          >
                            <dt className="text-xs text-muted shrink-0">{label}</dt>
                            <dd className="font-mono text-xs text-ink text-right break-all">
                              {value ?? (snapshot.authorized ? '—' : '需要设置页令牌')}
                            </dd>
                          </div>
                        ))}
                      </dl>
                      <p className="text-xs text-muted leading-snug">
                        连接目标由部署环境固定，页面不写入。更换数据库请改服务端环境变量 /{' '}
                        {(snapshot.configFile ?? '.runtime-config.json').split(/[\\/]/).pop()} 后重启。
                      </p>
                    </div>
                  ) : activeGroup.id === 'llm' ? (
                    <div className="space-y-3">
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <label className="text-xs text-ink flex items-center gap-2 min-w-0">
                            <span>厂商</span>
                            <code className="text-xs text-muted truncate">LLM_PROVIDER</code>
                          </label>
                          <span
                            className={`glass-chip text-xs px-2 py-0.5 shrink-0 ${
                              snapshot.entries.LLM_PROVIDER?.configured ? 'badge-success' : 'badge-warning'
                            }`}
                          >
                            {sourceLabel(snapshot.entries.LLM_PROVIDER)}
                          </span>
                        </div>
                        <select
                          className="glass-input w-full px-3 py-2 text-sm"
                          value={providerId}
                          onChange={(event) => handleProviderChange(event.target.value)}
                        >
                          <option value="">未选择</option>
                          {LLM_PROVIDERS.map((provider) => (
                            <option key={provider.id} value={provider.id}>
                              {provider.label}
                            </option>
                          ))}
                        </select>
                        {activeProvider?.note && (
                          <p className="text-xs text-muted leading-snug">{activeProvider.note}</p>
                        )}
                        {activeProvider?.keyUrl && (
                          <a
                            className="text-xs text-brand/80 underline"
                            href={activeProvider.keyUrl}
                            target="_blank"
                            rel="noreferrer"
                          >
                            打开控制台申请 / 查看 Key
                          </a>
                        )}
                      </div>

                      {activeGroup.fields
                        .filter((field) => field.key !== 'LLM_PROVIDER' && field.key !== 'DEEPSEEK_MODEL')
                        .map(renderField)}

                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <label className="text-xs text-ink flex items-center gap-2 min-w-0">
                            <span>模型</span>
                            <code className="text-xs text-muted truncate">DEEPSEEK_MODEL</code>
                          </label>
                          <span
                            className={`glass-chip text-xs px-2 py-0.5 shrink-0 ${
                              currentModel ? 'badge-success' : 'badge-warning'
                            }`}
                          >
                            {currentModel || '未选择'}
                          </span>
                        </div>
                        <div className="flex items-center gap-2">
                          <select
                            className="glass-input flex-1 px-3 py-2 text-sm font-mono"
                            value={currentModel}
                            onChange={(event) => setDraft('DEEPSEEK_MODEL', event.target.value)}
                          >
                            <option value="">未选择</option>
                            {modelOptions.map((id) => (
                              <option key={id} value={id}>
                                {id}
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            onClick={handleImportModels}
                            disabled={importing}
                            className="glass-btn text-xs px-3 py-2 shrink-0 disabled:opacity-50"
                          >
                            {importing ? '导入中…' : '导入模型'}
                          </button>
                        </div>
                        {importNote ? (
                          <p
                            className={`text-xs leading-snug ${
                              importNote.tone === 'ok' ? 'text-brand/80' : 'text-warning'
                            }`}
                          >
                            {importNote.text}
                          </p>
                        ) : (
                          <p className="text-xs text-muted leading-snug">
                            先填 Key 再点「导入模型」，列表来自厂商 GET /models；没保存也能试
                          </p>
                        )}
                      </div>
                    </div>
                  ) : (
                    activeGroup.fields.map(renderField)
                  )}
                </>
              )}
            </div>
          </div>
        )}

        <div className="config-footer flex items-center justify-between gap-3 mt-4 pt-3 border-t border-line shrink-0">
          <span className="text-xs text-muted">
            {dirtyKeys.length > 0 ? `${dirtyKeys.length} 项待保存` : '密钥只存服务端，前端不持有'}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setDrafts({})}
              disabled={dirtyKeys.length === 0 || saving}
              className="glass-btn-ghost text-sm px-3 py-1.5 disabled:opacity-40"
            >
              重置
            </button>
            <button
              type="button"
              onClick={handleSave}
              disabled={dirtyKeys.length === 0 || saving || !snapshot?.writable}
              className="glass-btn-primary text-sm px-4 py-1.5 disabled:opacity-40"
            >
              {saving ? '保存中…' : '保存'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default SettingsModal;
