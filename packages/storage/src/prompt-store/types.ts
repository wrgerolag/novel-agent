/**
 * 提示词版本库（S2-AI-02 / PRD FR-15）。
 *
 * 口径：
 * - 模板身份 = (scope, work_id, layer, key)；作品模板覆盖同 key 的全局模板；
 * - **版本不可变**：改模板 = 新增 `prompt_versions` 行，历史版本永久保留；
 * - `current_version_id` 是「当前生效版本」，回滚 = 指回旧版本（不新增版本）；
 * - 生成时把实际使用的版本号写进 `generations.prompt_versions_json`（配合 bundleHash 追溯）。
 */
'use strict';

export type PromptLayerCode = 'L1' | 'L2' | 'L3' | 'L4' | 'L5' | 'L6' | 'L7';

export interface PromptTemplateRecord {
  readonly id: string;
  readonly layer: PromptLayerCode;
  readonly key: string;
  readonly name: string | null;
  readonly scope: 'global' | 'work';
  readonly workId: string | null;
  readonly status: 'active' | 'archived';
  readonly currentVersionId: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface PromptVersionRecord {
  readonly id: string;
  readonly templateId: string;
  readonly versionNo: number;
  readonly content: string;
  readonly contentHash: string;
  readonly params: Record<string, unknown> | null;
  readonly purityResult: Record<string, unknown> | null;
  readonly createdBy: 'user' | 'seed' | 'import';
  readonly createdAt: Date;
}

export interface CreatePromptVersionInput {
  readonly templateId: string;
  readonly content: string;
  readonly params?: Record<string, unknown> | null;
  readonly purityResult?: Record<string, unknown> | null;
  readonly createdBy?: 'user' | 'seed' | 'import';
  /** false = 只落版本、不切换生效（默认切换，符合「保存即生效」）。 */
  readonly activate?: boolean;
}

export interface ResolvedPromptLayer {
  readonly templateId: string;
  readonly versionId: string;
  readonly versionNo: number;
  readonly content: string;
  readonly params: Record<string, unknown> | null;
  /** 'work' 表示该作品自己的模板；'global' 是全站默认。L5 需要区分二者（仿写强度只让位于作品级模板）。 */
  readonly scope: 'work' | 'global';
}

export interface PromptCalibrationRecord {
  readonly modelId: string;
  readonly layer: PromptLayerCode;
  readonly versionId: string | null;
  readonly temperature: number | null;
  readonly topP: number | null;
  readonly negativeListVersion: string | null;
  readonly score: number | null;
  readonly updatedAt: Date;
}

export interface UpsertCalibrationInput {
  readonly modelId: string;
  readonly layer: PromptLayerCode;
  readonly versionId?: string | null;
  readonly temperature?: number | null;
  readonly topP?: number | null;
  readonly negativeListVersion?: string | null;
  readonly score?: number | null;
}

export interface PromptAbTestRecord {
  readonly id: string;
  readonly chapterId: string;
  readonly versionA: string | null;
  readonly versionB: string | null;
  readonly resultAGenerationId: string | null;
  readonly resultBGenerationId: string | null;
  readonly chosen: boolean | null;
  readonly reason: string | null;
  readonly createdAt: Date;
}

export interface PromptStore {
  listTemplates(workId?: string): Promise<{
    readonly items: readonly (PromptTemplateRecord & { readonly currentVersion: PromptVersionRecord | null })[];
  }>;
  getTemplate(id: string): Promise<PromptTemplateRecord | null>;
  createTemplate(input: {
    layer: PromptLayerCode;
    key: string;
    name?: string | null;
    scope: 'global' | 'work';
    workId?: string | null;
  }): Promise<PromptTemplateRecord>;
  listVersions(templateId: string): Promise<readonly PromptVersionRecord[]>;
  getVersion(id: string): Promise<PromptVersionRecord | null>;
  /** 新增版本；默认同时切换为当前版本。 */
  createVersion(input: CreatePromptVersionInput): Promise<PromptVersionRecord>;
  /** 回滚/切换当前版本（目标必须属于该模板）。 */
  setCurrentVersion(templateId: string, versionId: string): Promise<PromptTemplateRecord>;
  /** 解析生效层：作品模板优先，其次全局；未配置的层不返回。 */
  resolveLayers(workId: string): Promise<Readonly<Partial<Record<PromptLayerCode, ResolvedPromptLayer>>>>;

  listCalibrations(modelId: string): Promise<readonly PromptCalibrationRecord[]>;
  upsertCalibration(input: UpsertCalibrationInput): Promise<PromptCalibrationRecord>;

  createAbTest(input: {
    chapterId: string;
    versionA: string | null;
    versionB: string | null;
  }): Promise<PromptAbTestRecord>;
  setAbGenerations(id: string, input: { a?: string | null; b?: string | null }): Promise<PromptAbTestRecord>;
  chooseAb(id: string, input: { chosen: boolean; reason?: string | null }): Promise<PromptAbTestRecord>;
  getAbTest(id: string): Promise<PromptAbTestRecord | null>;
}
