import { taskIntent } from './context-navigation.js';
import { contextIntent } from './context-intent.js';

export const dependencyLine =
  /^\s*(?:import\b|from\s+\S+\s+import\b|use\s+[\w\\]+;|#include\b|(?:require|include)(?:_once)?\b|(?:const|let|var)\s+.+?=\s*require\()/;
const branch = /\b(?:if|unless|switch|case|match|catch|except|throw|raise|reject)\b|\?\?|\? /;
const mutation =
  /(?:\+=|-=|\*=|\/=|(?:^|[^!=<>])=(?!=|>)|\b(?:set|update|save|write|persist)\w*\s*\()/i;

// These are bounded tie breakers, never a filter on the retrieval vocabulary.
export function behaviorSignals(query: string) {
  const task = taskIntent(query);
  const intent = contextIntent(query);
  const init =
    /\b(?:startup|boot\w*|init\w*|dependenc\w*|imports?|requires?|module[s]?|entrypoint)\b|запуск|инициализ|зависим|импорт/iu.test(
      query,
    );
  const failure =
    task === 'bugfix' ||
    task === 'diagnostic' ||
    intent === 'error' ||
    /\b(?:fail\w*|retry|timeouts?)\b|повтор|таймаут/iu.test(query);
  const compute =
    /\b(?:calculat\w*|comput\w*|count\w*|aggregate\w*|total\w*|sum)\b|расч[её]т|счита|подсч/iu.test(
      query,
    );
  const render =
    /\b(?:display|show|render\w*|hide|preview|layout|view)\b|отобраз|показ|скрыть|вывод/iu.test(
      query,
    );
  return {
    init,
    // "Import" alone can refer to a data transfer rather than module loading.
    checkDependencies:
      init &&
      failure &&
      /\b(?:startup|boot\w*|init\w*|dependenc\w*|modules?|entrypoint|importerror|requires?)\b|запуск|инициализ|зависим|модул/iu.test(
        query,
      ),
    score(line: string) {
      if (dependencyLine.test(line)) return init ? 3 : 0;
      if (failure && branch.test(line)) return 2;
      if (init && /\b(?:init\w*|load\w*|register\w*|setup|main|constructor)\s*\(/i.test(line))
        return 1.5;
      if (
        compute &&
        (/\b(?:return|reduce|sum|count)\b|[+*/-]=|\w\s*[+*/-]\s*\w/.test(line) ||
          mutation.test(line))
      )
        return 1.5;
      if (render && /(?:<[a-zA-Z]|\b(?:render|echo|display|visible|hidden|return)\b)/i.test(line))
        return 1.5;
      if (task === 'feature' && /\b(?:register|add|create|append)\w*\s*\(/i.test(line)) return 1;
      if (
        (intent === 'definition' || task === 'refactor') &&
        /\b(?:function|class|def|func|fn|interface)\b/.test(line)
      )
        return 1;
      return branch.test(line) || mutation.test(line) ? 0.5 : 0;
    },
  };
}
