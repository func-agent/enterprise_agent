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
import { Input, Textarea } from '../ui/input';
import { Select } from '../ui/select';
import { EmptyState } from '../ui';
import { CONDITION_OPERATORS, UNARY_CONDITION_OPERATORS, nodeMeta } from '../../workflow/nodeCatalog';
import { availableRefs, isRefValue, refText, type RefChoice } from '../../workflow/refs';
import { nextFieldKey, renameFieldKey } from '../../workflow/fields';
import type { JsonSchema, WorkflowDefinition, WorkflowNode, WorkflowNodeType } from '../../workflow/types';
import { listSkillCatalog } from '../../api';
import type { SkillSummary } from '../../types';


const LABEL_CLASS = 'text-muted-foreground mb-1 block text-xs font-medium';

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mb-4 last:mb-0">
      <h3 className="mb-2 text-xs font-semibold">{title}</h3>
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
          className={`rounded-md px-2 py-0.5 text-xs font-medium transition-colors ${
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
        <Select
          aria-label="引用项"
          value={refText(value)}
          onChange={(event) => onChange(event.target.value ? { $ref: event.target.value } : { $ref: '' })}
        >
          {refs.length === 0 ? <option value="">暂无可引用项</option> : null}
          {refs.map((item) => (
            <option key={item.ref} value={item.ref}>
              {item.label}
            </option>
          ))}
        </Select>
      ) : (
        <>
          {typedLiteral ? (
            <Select
              aria-label="字面量类型"

              value={literalType}
              onChange={(event) => {
                const next = event.target.value;
                onChange(next === 'number' ? 0 : next === 'boolean' ? true : '');
              }}
            >
              <option value="string">文本</option>
              <option value="number">数字</option>
              <option value="boolean">布尔</option>
            </Select>
          ) : null}
          {typedLiteral && literalType === 'boolean' ? (
            <Select
              aria-label="布尔值"

              value={typeof value === 'boolean' ? String(value) : 'true'}
              onChange={(event) => onChange(event.target.value === 'true')}
            >
              <option value="true">true</option>
              <option value="false">false</option>
            </Select>
          ) : (
            <Input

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
      {fragments.length === 0 ? <EmptyState text="还没有提示词片段" compact /> : null}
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
        <Select
          aria-label="条件模式"
          className="w-auto"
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
        </Select>
      </div>

      {mode === 'clause' ? (
        <div className="flex flex-col gap-1.5">
          <TemplateEditor typedLiteral value={clause.left} refs={refs} onChange={(next) => onChange({ ...clause, left: next })} />
          <Select
            aria-label="比较运算符"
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
          </Select>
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
      {entries.length === 0 ? <EmptyState text="还没有输出字段" compact /> : null}
      {entries.map(([key, item]) => (
        <div key={key} className="flex flex-col gap-1.5 rounded-lg border p-2">
          <div className="flex items-center gap-2">
            <Input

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
      {error ? <p className="text-destructive text-xs">{error}</p> : null}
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
      <Textarea
        className={`h-28 font-mono ${invalid ? 'border-destructive' : ''}`}
        value={text}
        spellCheck={false}
        onChange={(event) => {
          setText(event.target.value);
          setInvalid(false);
        }}
        onBlur={commit}
      />
      {invalid ? (
        <p className="text-destructive text-xs">JSON 解析失败，参数未保存（修正后重新失焦提交）。</p>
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
      {entries.length === 0 ? <EmptyState text="还没有输入字段" compact /> : null}
      {entries.map(([key, value]) => (
        <div key={key} className="flex flex-col gap-1.5 rounded-lg border p-2">
          <div className="flex items-center gap-2">
            <Input

              value={key}
              onChange={(event) => renameProperty(key, event.target.value, value)}
            />
            <Select
              aria-label="字段类型"
              className="w-auto"
              value={value.type ?? 'string'}
              onChange={(event) => updateProperty(key, { ...value, type: event.target.value as JsonSchema['type'] })}
            >
              {['string', 'number', 'integer', 'boolean', 'object', 'array'].map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </Select>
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
              className="accent-primary size-4"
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
      {error ? <p className="text-destructive text-xs">{error}</p> : null}
    </div>
  );
}

function JsonDefinitionEditor({
  value,
  onChange,
}: {
  value: unknown;
  onChange: (value: unknown) => void;
}) {
  const [text, setText] = useState(JSON.stringify(value ?? {}, null, 2));
  const [error, setError] = useState('');
  useEffect(() => {
    setText(JSON.stringify(value ?? {}, null, 2));
  }, [value]);
  return (
    <div className="flex flex-col gap-1.5">
      <Textarea
        className="min-h-48 font-mono text-xs"
        value={text}
        onChange={(event) => setText(event.target.value)}
        onBlur={() => {
          try {
            const parsed = JSON.parse(text) as unknown;
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('必须是 JSON 对象');
            onChange(parsed);
            setError('');
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
          }
        }}
      />
      {error ? <p className="text-destructive text-xs">子图 JSON 无法应用：{error}</p> : null}
      <p className="text-muted-foreground text-xs">包含独立开始、输出节点与 nodes / edges；失焦后校验并应用。</p>
    </div>
  );
}

export interface NodeConfigFormProps {
  node: WorkflowNode;
  definition: WorkflowDefinition;
  /** 当前应用上下文（可选）：技能下拉按它过滤（应用级绑定技能只在该应用下出现）。 */
  appId?: string;
  tools: Array<{ serverId: string; name: string; description: string; requiresConfirmation: boolean; readOnly: boolean }>;
  models: string[];
  onChange: (node: WorkflowNode) => void;
  onChangeDefinition: (definition: WorkflowDefinition) => void;
}

export function NodeConfigForm({
  node,
  definition,
  appId,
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
  /** 节点绑定的技能 —— 正文直接进本节点的 system 提示。 */
  const [skillOptions, setSkillOptions] = useState<SkillSummary[]>([]);
  useEffect(() => {
    let cancelled = false;
    void listSkillCatalog(appId || undefined)
      .then((catalog) => {
        if (!cancelled) setSkillOptions(catalog.data);
      })
      .catch(() => {
        /* 目录拉不到就没有可选技能 —— 不阻断节点编辑。 */
      });
    return () => {
      cancelled = true;
    };
  }, [appId]);
  const selectedSkills = Array.isArray(config.skills)
    ? config.skills.filter((item): item is string => typeof item === 'string')
    : [];
  const toggleNodeSkill = (id: string, checked: boolean): void => {
    patch({
      skills: checked
        ? [...selectedSkills.filter((item) => item !== id), id]
        : selectedSkills.filter((item) => item !== id),
    });
  };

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
            <Section title="技能">
              <p className="text-muted-foreground mb-2 text-xs">
                勾选的技能，其正文会直接进本节点的 system 提示 ——
                制度问答类工作流要的是确定性口径，不靠模型自己去发现、自己去取。
              </p>
              {skillOptions.length === 0 ? (
                <p className="text-muted-foreground text-xs">暂无可用技能（需先发布）。</p>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {skillOptions.map((skill) => {
                    const checked = selectedSkills.includes(skill.id);
                    return (
                      <label key={skill.id} className="flex items-start gap-2 text-xs">
                        <input
                          type="checkbox"
                          className="accent-primary size-4"
                          checked={checked}
                          onChange={(event) => toggleNodeSkill(skill.id, event.target.checked)}
                        />
                        <span>
                          <span className="block font-medium">{skill.name}</span>
                          <span className="text-muted-foreground block">{skill.description}</span>
                        </span>
                      </label>
                    );
                  })}
                </div>
              )}
            </Section>
            <Section title="模型">
              <Select
                aria-label="模型"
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
              </Select>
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
              <Select
                aria-label="工具"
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
              </Select>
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
            <Section title="技能">
              <p className="text-muted-foreground mb-2 text-xs">
                勾选的技能，其正文会直接进本节点的 system 提示 ——
                制度问答类工作流要的是确定性口径，不靠模型自己去发现、自己去取。
              </p>
              {skillOptions.length === 0 ? (
                <p className="text-muted-foreground text-xs">暂无可用技能（需先发布）。</p>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {skillOptions.map((skill) => {
                    const checked = selectedSkills.includes(skill.id);
                    return (
                      <label key={skill.id} className="flex items-start gap-2 text-xs">
                        <input
                          type="checkbox"
                          className="accent-primary size-4"
                          checked={checked}
                          onChange={(event) => toggleNodeSkill(skill.id, event.target.checked)}
                        />
                        <span>
                          <span className="block font-medium">{skill.name}</span>
                          <span className="text-muted-foreground block">{skill.description}</span>
                        </span>
                      </label>
                    );
                  })}
                </div>
              )}
            </Section>
            <Section title="模型">
              <Select
                aria-label="模型"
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
              </Select>
              <p className="text-muted-foreground text-xs">只能选择平台虚拟模型，不填写真实厂商与密钥。</p>
            </Section>
            <Section title="任务指令">
              <Input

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
                          className="accent-primary size-4"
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
                            <span className="text-warning">（需人工确认，Agent 不可用{selected ? '，请取消选择' : ''}）</span>
                          ) : !tool.readOnly ? (
                            <span className="text-warning">（非只读，Agent 不可用{selected ? '，请取消选择' : ''}）</span>
                          ) : null}
                        </span>
                      </label>
                    );
                  })}
                  {unavailableSelectedTools.map((ref) => (
                    <label key={ref} className="flex items-start gap-2 text-xs">
                      <input type="checkbox" className="accent-primary size-4" checked onChange={() => toggleAgentTool(ref, false)} />
                      <span className="text-warning">{ref}（当前不可用，请取消选择）</span>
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

                value={typeof config.title === 'string' ? config.title : ''}
                onChange={(event) => patch({ title: event.target.value })}
              />
            </Section>
            <Section title="审核说明">
              <Input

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
            <Section title="处理人角色（逗号分隔，可选）">
              <Input
                value={Array.isArray(config.assigneeRoles) ? config.assigneeRoles.join(',') : ''}
                placeholder="manager, platform-admin"
                onChange={(event) => patch({ assigneeRoles: event.target.value.split(',').map((item) => item.trim()).filter(Boolean) })}
              />
            </Section>
            <Section title="指定用户 ID（逗号分隔，可选）">
              <Input
                value={Array.isArray(config.assigneeUserIds) ? config.assigneeUserIds.join(',') : ''}
                placeholder="留空则沿用平台审批角色"
                onChange={(event) => patch({ assigneeUserIds: event.target.value.split(',').map((item) => item.trim()).filter(Boolean) })}
              />
            </Section>
            <div className="grid grid-cols-2 gap-2">
              <Section title="通过方式">
                <Select
                  aria-label="通过方式"
                  value={typeof config.mode === 'string' ? config.mode : 'any'}
                  onChange={(event) => patch({ mode: event.target.value })}
                >
                  <option value="any">或签：一人通过即可</option>
                  <option value="all">会签：达到人数才通过</option>
                </Select>
              </Section>
              <Section title="要求通过人数">
                <Input
                  type="number" min={1} max={100}
                  value={typeof config.requiredApprovals === 'number' ? config.requiredApprovals : ''}
                  placeholder={config.mode === 'all' ? '指定用户人数' : '1'}
                  onChange={(event) => patch({ requiredApprovals: event.target.value === '' ? undefined : Math.max(1, Math.trunc(Number(event.target.value) || 1)) })}
                />
              </Section>
            </div>
            <Section title="处理时限（分钟，可选）">
              <Input
                type="number" min={1} max={43200}
                value={typeof config.dueInMinutes === 'number' ? config.dueInMinutes : ''}
                placeholder="例如 1440（1 天）"
                onChange={(event) => patch({ dueInMinutes: event.target.value === '' ? undefined : Math.max(1, Math.trunc(Number(event.target.value) || 1)) })}
              />
            </Section>
            <label className="flex items-center gap-2 text-xs">
              <input
                type="checkbox" className="accent-primary size-4"
                checked={config.commentRequired === true}
                onChange={(event) => patch({ commentRequired: event.target.checked })}
              />
              处理审批时必须填写意见
            </label>
          </>
        );
      case 'transform':
        return (
          <>
            <Section title="转换方式">
              <Select
                aria-label="转换方式"
                value={typeof config.operation === 'string' ? config.operation : 'map'}
                onChange={(event) => patch({ operation: event.target.value })}
              >
                <option value="map">字段映射</option>
                <option value="template">文本模板</option>
                <option value="merge">对象合并</option>
                <option value="pick">字段提取</option>
                <option value="json">JSON 序列化</option>
              </Select>
            </Section>
            {config.operation === 'template' ? (
              <Section title="文本模板">
                <PromptEditor value={config.template} refs={refs} onChange={(next) => patch({ template: next })} />
              </Section>
            ) : null}
            {config.operation === 'merge' ? (
              <Section title="待合并对象数组">
                <ArgsEditor value={config.inputs} onChange={(next) => patch({ inputs: next })} />
              </Section>
            ) : null}
            {config.operation === 'pick' ? (
              <>
                <Section title="来源对象">
                  <TemplateEditor value={config.input} refs={refs} onChange={(next) => patch({ input: next })} />
                </Section>
                <Section title="字段名（逗号分隔）">
                  <Input
                    value={Array.isArray(config.keys) ? config.keys.join(',') : ''}
                    onChange={(event) => patch({ keys: event.target.value.split(',').map((key) => key.trim()).filter(Boolean) })}
                  />
                </Section>
              </>
            ) : null}
            {config.operation === 'json' ? (
              <Section title="序列化输入">
                <TemplateEditor value={config.input} refs={refs} onChange={(next) => patch({ input: next })} />
              </Section>
            ) : null}
            {config.operation === 'map' || config.operation === undefined ? (
              <Section title="字段映射">
                <FieldMapEditor value={(config.fields ?? {}) as Record<string, unknown>} refs={refs} onChange={(next) => patch({ fields: next })} />
              </Section>
            ) : null}
          </>
        );
      case 'http':
        return (
          <>
            <Section title="请求方法与地址">
              <div className="grid grid-cols-[120px_1fr] gap-2">
                <Select
                  aria-label="HTTP 方法"
                  value={typeof config.method === 'string' ? config.method : 'GET'}
                  onChange={(event) => patch({ method: event.target.value })}
                >
                  <option value="GET">GET</option>
                  <option value="POST">POST</option>
                  <option value="PUT">PUT</option>
                  <option value="PATCH">PATCH</option>
                  <option value="DELETE">DELETE</option>
                </Select>
                <Input
                  aria-label="HTTPS 地址"
                  value={typeof config.url === 'string' ? config.url : ''}
                  placeholder="https://api.example.com/path"
                  onChange={(event) => patch({ url: event.target.value })}
                />
              </div>
              <p className="text-muted-foreground text-xs">仅允许部署侧白名单中的 HTTPS 主机，不跟随重定向。</p>
            </Section>
            <Section title="请求头">
              <ArgsEditor value={config.headers} onChange={(next) => patch({ headers: next })} />
            </Section>
            <Section title="请求体">
              <ArgsEditor value={config.body} onChange={(next) => patch({ body: next })} />
            </Section>
            <Section title="凭证引用（可选）">
              <Input
                value={typeof config.secretRef === 'string' ? config.secretRef : ''}
                placeholder="例如 ERP_TOKEN"
                onChange={(event) => patch({ secretRef: event.target.value || undefined })}
              />
              <p className="text-muted-foreground text-xs">只引用服务端 WORKFLOW_HTTP_SECRET_* 变量名，不在流程中保存密钥。</p>
            </Section>
          </>
        );
      case 'loop':
        return (
          <>
            <Section title="待处理数组">
              <TemplateEditor value={config.items} refs={refs} onChange={(next) => patch({ items: next })} />
            </Section>
            <div className="grid grid-cols-2 gap-2">
              <Section title="最大次数">
                <Input
                  type="number" min={1} max={100}
                  value={typeof config.maxIterations === 'number' ? config.maxIterations : 20}
                  onChange={(event) => patch({ maxIterations: Math.max(1, Math.min(100, Math.trunc(Number(event.target.value) || 1))) })}
                />
              </Section>
              <Section title="并行度">
                <Input
                  type="number" min={1} max={10}
                  value={typeof config.concurrency === 'number' ? config.concurrency : 1}
                  onChange={(event) => patch({ concurrency: Math.max(1, Math.min(10, Math.trunc(Number(event.target.value) || 1))) })}
                />
              </Section>
            </div>
            <Section title="逐项输入映射">
              <ArgsEditor value={config.input} onChange={(next) => patch({ input: next })} />
              <p className="text-muted-foreground text-xs">每次迭代还会自动注入 item 与 index。</p>
            </Section>
            <Section title="内嵌子图">
              <JsonDefinitionEditor value={config.body} onChange={(next) => patch({ body: next })} />
            </Section>
            <label className="flex items-center gap-2 text-xs">
              <input
                type="checkbox" className="accent-primary size-4"
                checked={config.continueOnError === true}
                onChange={(event) => patch({ continueOnError: event.target.checked })}
              />
              单项失败后继续处理其它元素
            </label>
          </>
        );
      case 'subflow':
        return (
          <>
            <Section title="目标工作流 ID">
              <Input
                value={typeof config.workflowId === 'string' ? config.workflowId : ''}
                placeholder="已发布工作流的 ID"
                onChange={(event) => patch({ workflowId: event.target.value })}
              />
            </Section>
            <Section title="固定发布版本">
              <Input
                type="number" min={1}
                value={typeof config.version === 'number' ? config.version : 1}
                onChange={(event) => patch({ version: Math.max(1, Math.trunc(Number(event.target.value) || 1)) })}
              />
              <p className="text-muted-foreground text-xs">禁止递归；执行时按原运行者重新校验目标版本与资源权限。</p>
            </Section>
            <Section title="输入映射">
              <ArgsEditor value={config.input} onChange={(next) => patch({ input: next })} />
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

            value={typeof node.name === 'string' ? node.name : ''}
            placeholder={meta.label}
            onChange={(event) => onChange({ ...node, name: event.target.value })}
          />
        </div>
        <div>
          <label className={LABEL_CLASS} htmlFor="wf-node-id">
            节点 ID
          </label>
          <Input id="wf-node-id" className="font-mono" value={node.id} readOnly />
        </div>
      </Section>
      {renderByType()}
      <Section title="失败与重试">
        <Select
          aria-label="失败处理"
          value={typeof config.onError === 'string' ? config.onError : 'fail'}
          onChange={(event) => patch({ onError: event.target.value })}
        >
          <option value="fail">终止运行（也可单独连接 error 边）</option>
          <option value="continue">记录失败后继续成功路径</option>
        </Select>
        <div className="grid grid-cols-2 gap-2">
          <Input
            aria-label="只读节点重试次数"
            type="number" min={0} max={10}
            value={typeof config.maxRetries === 'number' ? config.maxRetries : ''}
            placeholder="默认 2"
            onChange={(event) => patch({ maxRetries: event.target.value === '' ? undefined : Math.max(0, Math.trunc(Number(event.target.value) || 0)) })}
          />
          <Input
            aria-label="重试退避毫秒"
            type="number" min={0} max={60000}
            value={typeof config.retryDelayMs === 'number' ? config.retryDelayMs : ''}
            placeholder="默认 1000"
            onChange={(event) => patch({ retryDelayMs: event.target.value === '' ? undefined : Math.max(0, Math.trunc(Number(event.target.value) || 0)) })}
          />
        </div>
      </Section>
      <Section title="运行方式">
        <Select
          aria-label="运行方式"
          value={definition.execution?.mode ?? 'sequential'}
          onChange={(event) => onChangeDefinition({
            ...definition,
            execution: { ...definition.execution, mode: event.target.value as 'sequential' | 'parallel' },
          })}
        >
          <option value="sequential">按拓扑顺序逐个执行</option>
          <option value="parallel">无依赖节点并行执行</option>
        </Select>
        {definition.execution?.mode === 'parallel' ? (
          <Input
            aria-label="最大并行度"
            type="number" min={1} max={10}
            value={definition.execution.maxParallelism ?? 5}
            onChange={(event) => onChangeDefinition({
              ...definition,
              execution: {
                ...definition.execution,
                maxParallelism: Math.max(1, Math.min(10, Math.trunc(Number(event.target.value) || 1))),
              },
            })}
          />
        ) : null}
      </Section>
    </div>
  );
}
