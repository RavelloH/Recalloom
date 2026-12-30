export const lexicalTokenizers=['unicode61','segmenter','bigram'] as const;
export type LexicalTokenizer=typeof lexicalTokenizers[number];

const words=/[\p{L}\p{N}\p{M}]+/gu;
const runs=/\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}\p{M}_@#./:+-])+/gu;
const isHan=/^\p{Script=Han}+$/u;
let segmenter:Intl.Segmenter|undefined;
const MAX_MATCH_TERMS=24;

function* project(text:string,tokenizer:LexicalTokenizer):Generator<string>{
  if(tokenizer==='unicode61'){
    yield* text.toLowerCase().match(words)??[];
    return;
  }
  for(const match of text.normalize('NFKC').toLowerCase().matchAll(runs)){
    const run=match[0];
    if(isHan.test(run)){
      if(tokenizer==='segmenter'){
        segmenter??=new Intl.Segmenter('zh',{granularity:'word'});
        for(const part of segmenter.segment(run))if(part.isWordLike)yield part.segment;
      }else{
        const characters=Array.from(run);
        if(characters.length===1){yield characters[0]!;continue;}
        for(let i=1;i<characters.length;i++)yield characters[i-1]!+characters[i]!;
      }
    }else{
      const parts=run.match(words)??[];
      yield* parts;
      if(parts.length>1 && /[_@#./:+-]/.test(run) && run.length<=128)yield parts.join('');
    }
  }
}

export function lexicalProjection(text:string,tokenizer:LexicalTokenizer='bigram'){
  return [...project(text,tokenizer)].join(' ');
}

/** Only generated, quoted terms enter MATCH. Caller punctuation has no query syntax. */
export function lexicalMatch(query:string,tokenizer:LexicalTokenizer='bigram'):string{
  const terms=new Set<string>();
  for(const term of project(query,tokenizer)){
    if(term.length<=100)terms.add(term);
    if(terms.size>=MAX_MATCH_TERMS)break;
  }
  return [...terms].map(term=>'"'+term.replaceAll('"','""')+'"').join(' OR ');
}
