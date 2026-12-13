import fs from 'node:fs/promises';
import Parser from 'tree-sitter';
import { getLanguageFromFilename } from 'ontoindex-shared';
import { getProvider } from '../../core/ingestion/languages/index.js';
import { getTreeSitterBufferSize } from '../../core/ingestion/constants.js';
import {
  collectNonVariableDefinitionNameStarts,
  getDefinitionNodeFromCaptures,
  getLabelFromCaptures,
  isShadowedVariableDefinition,
} from '../../core/ingestion/utils/ast-helpers.js';
import { createParserForLanguage } from '../../core/tree-sitter/parser-loader.js';

export interface LocalDefinition {
  startLine: number;
  endLine: number;
  kind: string;
}

export type DefinitionIndex = Map<string, LocalDefinition | null>;

/** Only trust unambiguous definitions in an immutable workspace snapshot. */
export async function workspaceDefinitions(
  file: string,
  snapshotPath: string,
): Promise<DefinitionIndex> {
  const language = getLanguageFromFilename(file);
  if (!language) return new Map();
  const provider = getProvider(language);
  if (!provider.treeSitterQueries) return new Map();
  const text = new TextDecoder('utf-8', { fatal: true }).decode(await fs.readFile(snapshotPath));
  const parser = await createParserForLanguage(language, file, text);
  const tree = parser.parse(text, undefined, { bufferSize: getTreeSitterBufferSize(text.length) });
  if (tree.rootNode.hasError) return new Map();
  const query = new Parser.Query(parser.getLanguage(), provider.treeSitterQueries);
  const index: DefinitionIndex = new Map();
  const matches = query.matches(tree.rootNode);
  const nonVariables = collectNonVariableDefinitionNameStarts(matches);
  const seen = new Set<string>();
  for (const match of matches) {
    const captures = Object.fromEntries(match.captures.map((c) => [c.name, c.node]));
    const definition = getDefinitionNodeFromCaptures(captures);
    const name = captures.name?.text;
    if (match.captures.some((c) => c.name.startsWith('definition.')) && (!definition || !name))
      return new Map();
    if (!definition || !name) continue;
    const kind = getLabelFromCaptures(captures, provider);
    if (!kind) return new Map();
    if (isShadowedVariableDefinition(kind, captures.name, nonVariables)) continue;
    // Exported declarations may also match a bare declaration at the same identifier.
    const identity = `${captures.name.startIndex}:${kind}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    // A second definition (including an overload) must use graph disambiguation.
    index.set(
      name,
      index.has(name)
        ? null
        : {
            startLine: definition.startPosition.row + 1,
            endLine: definition.endPosition.row + 1,
            kind,
          },
    );
  }
  return index;
}
