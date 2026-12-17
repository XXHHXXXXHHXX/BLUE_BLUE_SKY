import { parseScoreFromOutput } from '../src/utils/scoreParsing.ts';
console.log(JSON.stringify(parseScoreFromOutput('x\n{"scores":{"a":1,"b":2}}')));
