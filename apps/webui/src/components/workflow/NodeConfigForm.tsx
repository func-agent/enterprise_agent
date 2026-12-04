/**
 * 节点配置表单 —— 按节点类型给出对应字段。
 *
 * 表单只改**配置**（config / inputSchema / outputSchema），DAG 结构（节点、连线）
 * 由画布负责；两者分开才不会出现「改配置把连线改没了」。
 *
 * 引用（`{$ref}`）一律用选择器而不是手写：引用写错要到服务端校验才报错，
 * 体验太差。可引用项按拓扑上游实时计算（见 workflow/refs.ts）。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Input } from '../ui/input';
import { CONDITION_OPERATORS, UNARY_CONDITION_OPERATORS, nodeMeta } from '../../workflow/nodeCatalog';
import { availableRefs, isRefValue, refText, type RefChoice } from '../../workflow/refs';
import { nextFieldKey, renameFieldKey } from '../../workflow/fields';
import type { JsonSchema, WorkflowDefinition, WorkflowNode, WorkflowNodeType } from '../../workflow/types';

const FIELD_CLASS =
  'border-input bg-background focus-visible:border-ring focus-visible:ring-ring/50 h-9 w-full rounded-md border px-3 text-sm shadow-xs outline-none transition-[color,box-shadow] focus-visible:ring-[3px]';

const LABEL_CLASS = 'text-muted-foreground mb-1 block text-xs font-medium';

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mb-4 last:mb-0">
      <h4 className="mb-2 text-xs font-semibold">{title}</h4>
      <div className="flex flex-col gap-2.5">{children}</div>
    </section>
  );
}

function ModeSwitch({
  value,
  onChange,
  refDisabled = false,
}: {
  value: 'literal' | 'ref';
  onChange: (next: 'literal' | 'ref') => void;
  /** 没有可引用项时禁用「引用」模式 —— 切过去只能得到空引用（服务端判 invalid_ref）。 */
  refDisabled?: boolean;
}) {
  return (
    <div className="bg-muted inline-flex w-fit rounded-lg p-0.5">
      {(['literal', 'ref'] as const).map((item) => (
        <button
          key={item}
          type="button"
          aria-pressed={value === item}
          disabled={item === 'ref' && refDisabled}
          title={item === 'ref' && refDisabled ? '当前没有可引用的上游字段' : undefined}
          onClick={() => onChange(item)}
          className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors ${
            value === item ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'
          }`}
        >
          {item === 'literal' ? '固定值' : '引用'}
        </button>
      ))}
    </div>
  );
}

/**
 * 单值编辑器 —— 字面量或引用二选一。
 * 引用模式下用下拉列出可引用项，避免手写 `$ref` 出错。
 */
function TemplateEditor({
  value,
  refs,
  onChange,
  placeholder,
  typedLiteral = false,
}: {
  value: unknown;
  refs: RefChoice[];
  onChange: (next: unknown) => void;
  placeholder?: string;
  typedLiteral?: boolean;
}) {
  const mode: 'literal' | 'ref' = isRefValue(value) ? 'ref' : 'literal';
  const literal = mode === 'literal' ? (typeof value === 'string' ? value : value === undefined ? '' : String(value)) : '';
  const literalType = typeof value === 'number' ? 'number' : typeof value === 'boolean' ? 'boolean' : 'string';
  return (
    <div className="flex flex-col gap-1.5">
      <ModeSwitch
        value={mode}
        refDisabled={refs.length === 0}
        onChange={(next) => {
          if (next === 'ref') {
            // 没有可引用项就不切：空引用 `$ref: ''` 会被服务端判成非法引用。
            if (refs.length === 0) return;
            onChange({ $ref: refs[0].ref });
          } else {
            onChange(typeof value === 'string' ? value : '');
          }
        }}
      />
      {mode === 'ref' ? (
        <select
          className={FIELD_CLASS}
          value={refText(value)}
          onChange={(event) => onChange(event.target.value ? { $ref: event.target.value } : { $ref: '' })}
        >
          {refs.length === 0 ? <option value="">暂无可引用项</option> : null}
          {refs.map((item) => (
            <option key={item.ref} value={item.ref}>
              {item.label}
            </option>
          ))}
        </select>
      ) : (
        <>
          {typedLiteral ? (
            <select
              aria-label="字面量类型"
              className={FIELD_CLASS}
              value={literalType}
              onChange={(event) => {
                const next = event.target.value;
                onChange(next === 'number' ? 0 : next === 'boolean' ? true : '');
              }}
            >
              <option value="string">文本</option>
              <option value="number">数字</option>
              <option value="boolean">布尔</option>
            </select>
          ) : null}
          {typedLiteral && literalType === 'boolean' ? (
            <select
              aria-label="布尔值"
              className={FIELD_CLASS}
              value={typeof value === 'boolean' ? String(value) : 'true'}
              onChange={(event) => onChange(event.target.value === 'true')}
            >
              <option value="true">true</option>
              <option value="false">false</option>
            </select>
          ) : (
            <Input
              className={FIELD_CLASS}
              type={typedLiteral && literalType === 'number' ? 'number' : 'text'}
              value={literal}
              placeholder={placeholder}
              onChange={(event) => {
                if (typedLiteral && literalType === 'number') {
                  onChange(event.target.value === '' ? '' : Number(event.target.value));
                } else {
                  onChange(event.target.value);
                }
              }}
            />
          )}
        </>
      )}
    </div>
  );
}

/** 提示词编辑器 —— 服务端允许字符串或片段数组两种形态。 */
function PromptEditor({
  value,
  refs,
  onChange,
}: {
  value: unknown;
  refs: RefChoice[];
  onChange: (next: unknown) => void;
}) {
  const fragments: unknown[] = Array.isArray(value) ? value : value === undefined ? [] : [value];
  const update = (index: number, next: unknown): void => {
    const copy = [...fragments];
    copy[index] = next;
    onChange(copy);
  };
  return (
    <div className="flex flex-col gap-2">
      {fragments.length === 0 ? <p className="text-muted-foreground text-xs">还没有提示词片段</p> : null}
      {fragments.map((fragment, index) => (
        <div key={index} className="flex flex-col gap-1.5">
          <TemplateEditor
            value={fragment}
            refs={refs}
            onChange={(next) => update(index, next)}
            placeholder="提示词片段"
          />
          {fragments.length > 1 ? (
            <button
              type="button"
              className="text-muted-foreground hover:text-destructive self-end text-xs"
              onClick={() => onChange(fragments.filter((_, i) => i !== index))}
            >
              删除该片段
            </button>
          ) : null}
        </div>
      ))}
      <button
        type="button"
        className="btn btn-ghost btn-sm self-start"
        onClick={() => onChange([...fragments, ''])}
      >
        添加片段
      </button>
    </div>
  );
}

type ConditionClause = Record<string, unknown>;

/**
 * 默认比较子句。
 *
 * 有可引用项时引用第一个；没有时用字面量空串 ——
 * 空引用 `{ $ref: '' }` 会被服务端判成非法引用，新建即不可保存。
 */
function defaultClause(refs: RefChoice[]): ConditionClause {
  return {
    left: refs.length > 0 ? { $ref: refs[0].ref } : '',
    operator: 'eq',
    right: '',
  };
}

/** 条件表达式编辑器 —— 比较子句与逻辑组合（all / any / not）。 */
function ConditionEditor({
  value,
  refs,
  onChange,
  depth = 0,
}: {
  value: unknown;
  refs: RefChoice[];
  onChange: (next: unknown) => void;
  depth?: number;
}) {
  const clause = (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as ConditionClause;
  const mode: 'clause' | 'all' | 'any' | 'not' = 'all' in clause ? 'all' : 'any' in clause ? 'any' : 'not' in clause ? 'not' : 'clause';
  const operator = typeof clause.operator === 'string' ? clause.operator : 'eq';
  const unary = UNARY_CONDITION_OPERATORS.has(operator);
  const children = mode === 'all' || mode === 'any'
    ? (Array.isArray(clause[mode]) ? (clause[mode] as unknown[]) : [])
    : [];

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <select
          className={`${FIELD_CLASS} w-auto`}
          value={mode}
          onChange={(event) => {
            const next = event.target.value;
            const clause = defaultClause(refs);
            if (next === 'clause') onChange(clause);
            else if (next === 'not') onChange({ not: clause });
            // all / any 必须是**非空**数组（服务端直接拒空的），所以先放一个默认子句
            else onChange({ [next]: [clause] });
          }}
        >
          <option value="clause">比较</option>
          <option value="all">全部满足</option>
          <option value="any">任一满足</option>
          <option value="not">取反</option>
        </select>
      </div>

      {mode === 'clause' ? (
        <div className="flex flex-col gap-1.5">
          <TemplateEditor typedLiteral value={clause.left} refs={refs} onChange={(next) => onChange({ ...clause, left: next })} />
          <select
            className={FIELD_CLASS}
            value={operator}
            onChange={(event) => {
              const nextOperator = event.target.value;
              const nextClause: ConditionClause = { ...clause, operator: nextOperator };
              if (UNARY_CONDITION_OPERATORS.has(nextOperator)) delete nextClause.right;
              else if (!('right' in nextClause)) nextClause.right = '';
              onChange(nextClause);
            }}
          >
            {CONDITION_OPERATORS.map((item) => (
              <option key={item} value={item}>
                {item}
              </option>
            ))}
          </select>
          {unary ? null : (
            <TemplateEditor typedLiteral value={clause.right} refs={refs} onChange={(next) => onChange({ ...clause, right: next })} />
          )}
        </div>
      ) : null}

      {mode === 'not' ? (
        <ConditionEditor
          value={clause.not}
          refs={refs}
          depth={depth + 1}
          onChange={(next) => onChange({ not: next })}
        />
      ) : null}

      {mode === 'all' || mode === 'any' ? (
        <div className="flex flex-col gap-2 border-l pl-3">
          {children.map((child, index) => (
            <div key={index} className="flex flex-col gap-1">
              <ConditionEditor
                value={child}
                refs={refs}
                depth={depth + 1}
                onChange={(next) => {
                  const copy = [...children];
                  copy[index] = next;
                  onChange({ [mode]: copy });
                }}
              />
              <button
                type="button"
                className="text-muted-foreground hover:text-destructive self-end text-xs disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:text-muted-foreground"
                // all / any 必须是非空数组（服务端直接拒空的），最后一个子条件不能删。
                disabled={children.length <= 1}
                title={children.length <= 1 ? '至少要保留一个子条件' : undefined}
                onClick={() => onChange({ [mode]: children.filter((_, i) => i !== index) })}
              >
                删除该子条件
              </button>
            </div>
          ))}
          <button
            type="button"
            className="btn btn-ghost btn-sm self-start"
            onClick={() => onChange({ [mode]: [...children, defaultClause(refs)] })}
          >
            添加子条件
          </button>
        </div>
      ) : null}
    </div>
  );
}

/** 键值对编辑器 —— 用于输出节点的字段映射。 */
function FieldMapEditor({
  value,
  refs,
  onChange,
}: {
  value: Record<string, unknown>;
  refs: RefChoice[];
  onChange: (next: Record<string, unknown>) => void;
}) {
  const entries = Object.entries(value);
  const [error, setError] = useState<string | null>(null);
  const setEntry = (key: string, next: unknown): void => onChange({ ...value, [key]: next });
  const removeEntry = (key: string): void => {
    const copy = { ...value };
    delete copy[key];
    setError(null);
    onChange(copy);
  };
  return (
    <div className="flex flex-col gap-2">
      {entries.length === 0 ? <p className="text-muted-foreground text-xs">还没有输出字段</p> : null}
      {entries.map(([key, item]) => (
        <div key={key} className="flex flex-col gap-1.5 rounded-lg border p-2">
          <div className="flex items-center gap-2">
            <Input
              className={FIELD_CLASS}
              value={key}
              onChange={(event) => {
                const renamed = renameFieldKey(value, key, event.target.value, item);
                if (!renamed.ok) {
                  setError(renamed.error);
                  return;
                }
                setError(null);
                onChange(renamed.value);
              }}
            />
            <button
              type="button"
              className="text-muted-foreground hover:text-destructive text-xs"
              onClick={() => removeEntry(key)}
            >
              删除
            </button>
          </div>
          <TemplateEditor value={item} refs={refs} onChange={(next) => setEntry(key, next)} />
        </div>
      ))}
      <button
        type="button"
        className="btn btn-ghost btn-sm self-start"
        onClick={() => onChange({ ...value, [nextFieldKey(value)]: '' })}
      >
        添加输出字段
      </button>
      {error ? <p className="text-destructive text-[11px]">{error}</p> : null}
    </div>
  );
}

/**
 * 工具参数 JSON 编辑器。
 *
 * 直接把 `JSON.stringify(args)` 当受控值会吞掉用户输入：
 * 打字中途只要 JSON 短暂非法（少个引号、加个逗号），受控值就被打回上一次的
 * 合法内容，光标跳回原处，用户根本没法把一段 JSON 敲完。
 *
 * 这里改成**本地缓冲 + 失焦提交**：输入期间完全不受控，提交前做校验；
 * 失焦时若仍是非法 JSON，还原成上一次合法值并给出提示。
 */
function ArgsEditor({
  value,
  onChange,
}: {
  value: unknown;
  onChange: (next: Record<string, unknown>) => void;
}) {
  const serialized = JSON.stringify(
    value && typeof value === 'object' && !Array.isArray(value) ? value : {},
    null,
    2,
  );
  const [text, setText] = useState(serialized);
  const [invalid, setInvalid] = useState(false);
  /** 外部改动（切换工具等）时的最新序列化值，用于还原。 */
  const externalRef = useRef(serialized);

  useEffect(() => {
    // 只有外部真的换了一份定义才重置输入框；用户自己敲出来的内容不动
    if (externalRef.current !== serialized) {
      externalRef.current = serialized;
      setText(serialized);
      setInvalid(false);
    }
  }, [serialized]);

  const commit = (): void => {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setInvalid(true);
        return;
      }
      setInvalid(false);
      onChange(parsed as Record<string, unknown>);
    } catch {
      // **保留用户输入**：解析失败就把内容换回旧值的话，用户敲到一半的 JSON
      // 会凭空消失，只剩一个红框，看不出「为什么我的修改没生效」。
      // 内容留着、标红、参数不提交，修正后重新失焦即可。
      setInvalid(true);
    }
  };

  return (
    <div className="flex flex-col gap-1">
      <textarea
        className={`${FIELD_CLASS} h-28 font-mono ${invalid ? 'border-destructive' : ''}`}
        value={text}
        spellCheck={false}
        onChange={(event) => {
          setText(event.target.value);
          setInvalid(false);
        }}
        onBlur={commit}
      />
      {invalid ? (
        <p className="text-destructive text-[11px]">JSON 解析失败，参数未保存（修正后重新失焦提交）。</p>
      ) : null}
    </div>
  );
}

/** 输入表单字段编辑器 —— 同时维护工作流 inputSchema 与开始节点的字段清单。 */
function InputSchemaEditor({
  schema,
  onChange,
}: {
  schema: JsonSchema | undefined;
  onChange: (next: JsonSchema) => void;
}) {
  const properties = schema?.properties ?? {};
  const required = schema?.required ?? [];
  const entries = Object.entries(properties);
  const [error, setError] = useState<string | null>(null);

  /**
   * 重命名字段。
   *
   * 两条硬规则：
   * 1. 不允许与已有字段同名 —— 直接覆盖会**静默丢字段**（原字段的 schema 被顶掉）；
   * 2. 不允许原型污染键 —— 服务端会拒，且前端赋值还会把字段本身弄丢。
   */
  const renameProperty = (key: string, nextKey: string, value: JsonSchema): void => {
    const renamed = renameFieldKey(properties, key, nextKey, value);
    if (!renamed.ok) {
      setError(renamed.error);
      return;
    }
    setError(null);
    onChange({
      ...(schema ?? { type: 'object' }),
      type: 'object',
      properties: renamed.value,
      required: required.map((item) => (item === key ? renamed.key : item)),
    });
  };

  const updateProperty = (key: string, next: JsonSchema): void => {
    onChange({ ...(schema ?? { type: 'object' }), type: 'object', properties: { ...properties, [key]: next } });
  };
  const removeProperty = (key: string): void => {
    const nextProperties = { ...properties };
    delete nextProperties[key];
    onChange({
      ...(schema ?? { type: 'object' }),
      type: 'object',
      properties: nextProperties,
      required: required.filter((item) => item !== key),
    });
  };
  return (
    <div className="flex flex-col gap-2">
      {entries.length === 0 ? <p className="text-muted-foreground text-xs">还没有输入字段</p> : null}
      {entries.map(([key, value]) => (
        <div key={key} className="flex flex-col gap-1.5 rounded-lg border p-2">
          <div className="flex items-center gap-2">
            <Input
              className={FIELD_CLASS}
              value={key}
              onChange={(event) => renameProperty(key, event.target.value, value)}
            />
            <select
              className={`${FIELD_CLASS} w-auto`}
              value={value.type ?? 'string'}
              onChange={(event) => updateProperty(key, { ...value, type: event.target.value as JsonSchema['type'] })}
            >
              {['string', 'number', 'integer', 'boolean', 'object', 'array'].map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="text-muted-foreground hover:text-destructive text-xs"
              onClick={() => removeProperty(key)}
            >
              删除
            </button>
          </div>
          <label className="text-muted-foreground flex items-center gap-1.5 text-xs">
            <input
              type="checkbox"
              checked={required.includes(key)}
              onChange={(event) => {
                const next = event.target.checked
                  ? [...required, key]
                  : required.filter((item) => item !== key);
                onChange({ ...(schema ?? { type: 'object' }), type: 'object', properties, required: next });
              }}
            />
            必填
          </label>
        </div>
      ))}
      <button
        type="button"
        className="btn btn-ghost btn-sm self-start"
        onClick={() =>
          onChange({
            ...(schema ?? { type: 'object' }),
            type: 'object',
            properties: { ...properties, [nextFieldKey(properties)]: { type: 'string' } },
          })
        }
      >
        添加输入字段
      </button>
      {error ? <p className="text-destructive text-[11px]">{error}</p> : null}
    </div>
  );
}

export interface NodeConfigFormProps {
  node: WorkflowNode;
  definition: WorkflowDefinition;
  tools: Array<{ serverId: string; name: string; description: string; requiresConfirmation: boolean; readOnly: boolean }>;
  models: string[];
  onChange: (node: WorkflowNode) => void;
  onChangeDefinition: (definition: WorkflowDefinition) => void;
}

export function NodeConfigForm({
  node,
  definition,
  tools,
  models,
  onChange,
  onChangeDefinition,
}: NodeConfigFormProps) {
  const refs = useMemo(() => availableRefs(definition, node.id), [definition, node.id]);
  const meta = nodeMeta(node.type);
  const config = (node.config ?? {}) as Record<string, unknown>;
  const selectedModel = typeof config.model === 'string' ? config.model : '';
  const selectedTool = `${typeof config.serverId === 'string' ? config.serverId : ''}/${typeof config.tool === 'string' ? config.tool : ''}`;
  const selectedToolExists = tools.some((item) => `${item.serverId}/${item.name}` === selectedTool);

  const patch = (changes: Record<string, unknown>): void => {
    onChange({ ...node, config: { ...config, ...changes } });
  };

  /** Agent 节点的允许工具集合 —— `serverId/tool` 形态，与服务端校验同口径。 */
  const selectedTools = Array.isArray(config.allowedTools)
    ? config.allowedTools.filter((item): item is string => typeof item === 'string')
    : [];
  const knownToolRefs = new Set(tools.map((tool) => `${tool.serverId}/${tool.name}`));
  const unavailableSelectedTools = selectedTools.filter((ref) => !knownToolRefs.has(ref));
  const toggleAgentTool = (ref: string, checked: boolean): void => {
    patch({
      allowedTools: checked
        ? [...selectedTools.filter((item) => item !== ref), ref]
        : selectedTools.filter((item) => item !== ref),
    });
  };

  const renderByType = ()=> {
    switch (node.type as WorkflowNodeType) {
      case 'input':
        return (
          <Section title="输入表单字段">
            <InputSchemaEditor
              schema={definition.inputSchema}
              onChange={(next) => {
                // inputSchema 与开始节点的 config.fields **必须同步改**：
                // 服务端要求 fields 里的每个字段都在 inputSchema 中声明，
                // 且必须覆盖 inputSchema.required。
                // 只改 inputSchema 不改 fields，用户勾一个「必填」就必然保存失败，
                // 而失败点在校验期才暴露 —— 必须在表单里一次改到位。
                const fields = Object.keys(next.properties ?? {});
                onChangeDefinition({
                  ...definition,
                  inputSchema: next,
                  nodes: definition.nodes.map((item) =>
                    item.type === 'input'
                      ? { ...item, config: { ...(item.config ?? {}), fields } }
                      : item,
                  ),
                });
              }}
            />
            <p className="text-muted-foreground text-xs">
              开始节点引用这些字段；下游节点用「引用」方式取值。字段清单会同步到开始节点，无需另行维护。
            </p>
          </Section>
        );
      case 'llm':
        return (
          <>
            <Section title="模型">
              <select
                className={FIELD_CLASS}
                value={selectedModel}
                onChange={(event) => patch({ model: event.target.value })}
              >
                {models.length === 0 ? <option value="">暂无可用模型</option> : null}
                {selectedModel && !models.includes(selectedModel) ? (
                  <option value={selectedModel}>{selectedModel}（当前不可用）</option>
                ) : null}
                {models.map((item) => (
                  <option key={item} value={item}>
                    {item}
                  </option>
                ))}
              </select>
              <p className="text-muted-foreground text-xs">只能选择平台虚拟模型，不填写真实厂商与密钥。</p>
            </Section>
            <Section title="系统提示词">
              <PromptEditor value={config.systemPrompt} refs={refs} onChange={(next) => patch({ systemPrompt: next })} />
            </Section>
            <Section title="用户提示词">
              <PromptEditor value={config.userPrompt} refs={refs} onChange={(next) => patch({ userPrompt: next })} />
            </Section>
            <Section title="输出上限">
              <Input
                className={FIELD_CLASS}
                type="number"
                min={1}
                value={typeof config.maxOutputTokens === 'number' ? config.maxOutputTokens : ''}
                // min 属性只影响步进器与表单校验，用户照样能敲 0 ——
                // 服务端要求正整数（invalid_config），这里直接夹住。
                onChange={(event) => {
                  const raw = event.target.value;
                  patch({
                    maxOutputTokens: raw === ''
                      ? undefined
                      : Math.max(1, Math.trunc(Number(raw) || 1)),
                  });
                }}
              />
            </Section>
          </>
        );
      case 'knowledge':
        return (
          <>
            <Section title="检索问题">
              <TemplateEditor
                value={config.query}
                refs={refs}
                onChange={(next) => patch({ query: next })}
                placeholder="检索问题"
              />
            </Section>
            <Section title="返回条数">
              <Input
                className={FIELD_CLASS}
                type="number"
                min={1}
                max={100}
                value={typeof config.topK === 'number' ? config.topK : ''}
                onChange={(event) => {
                  const raw = event.target.value;
                  patch({
                    topK: raw === ''
                      ? undefined
                      : Math.min(100, Math.max(1, Math.trunc(Number(raw) || 1))),
                  });
                }}
              />
            </Section>
            <Section title="知识范围">
              <Input
                className={FIELD_CLASS}
                value={typeof config.knowledgeScope === 'string' ? config.knowledgeScope : ''}
                placeholder="留空表示不额外限定部门"
                onChange={(event) => patch({ knowledgeScope: event.target.value || undefined })}
              />
              <p className="text-muted-foreground text-xs">只能填写当前身份有权限的部门，否则运行期会被检索层拒绝。</p>
            </Section>
          </>
        );
      case 'tool':
        return (
          <>
            <Section title="工具">
              <select
                className={FIELD_CLASS}
                value={selectedTool}
                onChange={(event) => {
                  const found = tools.find((item) => `${item.serverId}/${item.name}` === event.target.value);
                  patch({ tool: found?.name ?? '', serverId: found?.serverId ?? '' });
                }}
              >
                <option value="/">请选择工具</option>
                {selectedTool !== '/' && !selectedToolExists ? (
                  <option value={selectedTool}>{selectedTool}（当前不可用）</option>
                ) : null}
                {tools.map((item) => (
                  <option key={`${item.serverId}/${item.name}`} value={`${item.serverId}/${item.name}`}>
                    {item.serverId}/{item.name}
                    {item.requiresConfirmation ? '（需人工确认）' : ''}
                  </option>
                ))}
              </select>
              <p className="text-muted-foreground text-xs">
                {tools.find((item) => item.name === config.tool && item.serverId === config.serverId)?.description ?? ''}
              </p>
            </Section>
            <Section title="参数">
              <ArgsEditor value={config.args} onChange={(next) => patch({ args: next })} />
              <p className="text-muted-foreground text-xs">
                JSON 对象；参数值支持 <code className="font-mono">{'{"$ref": "input.question"}'}</code> 形式。
              </p>
            </Section>
          </>
        );
      case 'condition':
        return (
          <Section title="条件表达式">
            <ConditionEditor value={config.condition} refs={refs} onChange={(next) => patch({ condition: next })} />
            <p className="text-muted-foreground text-xs">真分支走 true 出口，假分支走 false 出口。</p>
          </Section>
        );
      case 'agent':
        return (
          <>
            <Section title="模型">
              <select
                className={FIELD_CLASS}
                value={selectedModel}
                onChange={(event) => patch({ model: event.target.value })}
              >
                {models.length === 0 ? <option value="">暂无可用模型</option> : null}
                {selectedModel && !models.includes(selectedModel) ? (
                  <option value={selectedModel}>{selectedModel}（当前不可用）</option>
                ) : null}
                {models.map((item) => (
                  <option key={item} value={item}>
                    {item}
                  </option>
                ))}
              </select>
              <p className="text-muted-foreground text-xs">只能选择平台虚拟模型，不填写真实厂商与密钥。</p>
            </Section>
            <Section title="任务指令">
              <Input
                className={FIELD_CLASS}
                value={typeof config.instruction === 'string' ? config.instruction : ''}
                onChange={(event) => patch({ instruction: event.target.value })}
                placeholder="Agent 要完成的任务"
              />
              <p className="text-muted-foreground text-xs">
                指令是 Agent 的任务书（纯文本）；上游产物会作为材料整体交给它。
              </p>
            </Section>
            <Section title="最大迭代次数">
              <Input
                className={FIELD_CLASS}
                type="number"
                min={1}
                value={typeof config.maxIterations === 'number' ? config.maxIterations : ''}
                onChange={(event) => {
                  const raw = event.target.value;
                  patch({
                    maxIterations: raw === ''
                      ? undefined
                      : Math.max(1, Math.trunc(Number(raw) || 1)),
                  });
                }}
              />
              <p className="text-muted-foreground text-xs">
                自主循环最多转多少轮；用尽仍无结论时该节点失败，不会空转。
              </p>
            </Section>
            <Section title="允许调用的工具">
              {tools.length === 0 && selectedTools.length === 0 ? (
                <p className="text-muted-foreground text-xs">当前没有可用工具，Agent 只做一次模型调用。</p>
              ) : (
                <div className="flex max-h-48 flex-col gap-1 overflow-y-auto">
                  {tools.map((tool) => {
                    const ref = `${tool.serverId}/${tool.name}`;
                    const selected = selectedTools.includes(ref);
                    const unavailable = tool.requiresConfirmation || !tool.readOnly;
                    return (
                      <label key={ref} className="flex items-start gap-2 text-xs">
                        <input
                          type="checkbox"
                          checked={selected}
                          disabled={unavailable && !selected}
                          onChange={(event) => {
                            if (unavailable && event.target.checked) return;
                            toggleAgentTool(ref, event.target.checked);
                          }}
                        />
                        <span>
                          {ref}
                          {tool.requiresConfirmation ? (
                            <span className="text-amber-600">（需人工确认，Agent 不可用{selected ? '，请取消选择' : ''}）</span>
                          ) : !tool.readOnly ? (
                            <span className="text-amber-600">（非只读，Agent 不可用{selected ? '，请取消选择' : ''}）</span>
                          ) : null}
                        </span>
                      </label>
                    );
                  })}
                  {unavailableSelectedTools.map((ref) => (
                    <label key={ref} className="flex items-start gap-2 text-xs">
                      <input type="checkbox" checked onChange={() => toggleAgentTool(ref, false)} />
                      <span className="text-amber-600">{ref}（当前不可用，请取消选择）</span>
                    </label>
                  ))}
                </div>
              )}
              <p className="text-muted-foreground text-xs">
                自主循环里没有审批点：仅允许明确只读的工具；需审批或可能写入的操作请用「工具」节点。
              </p>
            </Section>
          </>
        );
      case 'approval':
        return (
          <>
            <Section title="审核标题">
              <Input
                className={FIELD_CLASS}
                value={typeof config.title === 'string' ? config.title : ''}
                onChange={(event) => patch({ title: event.target.value })}
              />
            </Section>
            <Section title="审核说明">
              <Input
                className={FIELD_CLASS}
                value={typeof config.description === 'string' ? config.description : ''}
                onChange={(event) => patch({ description: event.target.value })}
              />
            </Section>
            <Section title="摘要">
              <TemplateEditor
                value={config.summary}
                refs={refs}
                onChange={(next) => patch({ summary: next })}
                placeholder="展示给审批人的摘要"
              />
            </Section>
          </>
        );
      case 'output':
        return (
          <Section title="输出字段">
            <FieldMapEditor
              value={(config.fields ?? {}) as Record<string, unknown>}
              refs={refs}
              onChange={(next) => patch({ fields: next })}
            />
          </Section>
        );
      default:
        return (
          <p className="text-muted-foreground text-sm">
            {meta.label} 节点暂无配置项（该节点类型属于后续阶段，服务端还没有处理器）。
          </p>
        );
    }
  };

  return (
    <div>
      <Section title="节点">
        <div>
          <label className={LABEL_CLASS} htmlFor="wf-node-name">
            显示名称
          </label>
          <Input
            id="wf-node-name"
            className={FIELD_CLASS}
            value={typeof node.name === 'string' ? node.name : ''}
            placeholder={meta.label}
            onChange={(event) => onChange({ ...node, name: event.target.value })}
          />
        </div>
        <div>
          <label className={LABEL_CLASS} htmlFor="wf-node-id">
            节点 ID
          </label>
          <Input id="wf-node-id" className={`${FIELD_CLASS} font-mono`} value={node.id} readOnly />
        </div>
      </Section>
      {renderByType()}
    </div>
  );
}
