// 负责知识库正文清理、Markdown 文档解析与按关键词检索片段。
export function cleanContent(content) {
  if (!content.includes('\n') && content.includes('\\n')) content = content.replaceAll('\\n', '\n');
  return content.replace(/!\[[^\]]*\]\([^)]*\)/gu, '[图片省略]')
    .split('\n').filter(line => !line.includes('x-oss-security-token')).join('\n');
}

export function parseKnowledgeMarkdown(markdown, notebookId) {
  const text = markdown.replaceAll('\r\n', '\n');
  if (text.match(/^知识库ID：([^\n]+)$/mu)?.[1].trim() !== notebookId) {
    throw new Error('知识库文件与 notebookId 不一致');
  }
  const markers = [...text.matchAll(/^<!-- source-id: ([A-Za-z0-9_-]+) -->\n## ([^\n]+)\n/gmu)];
  if (!markers.length) throw new Error('知识库没有可用正文，请保留 source-id 标记和标题行');
  const ids = new Set();
  return markers.map((marker, index) => {
    const id = marker[1];
    const title = marker[2].trim();
    const content = text.slice(marker.index + marker[0].length, markers[index + 1]?.index ?? text.length).trim();
    if (ids.has(id) || !title || title.length > 500 || !content) throw new Error('知识库资料格式异常：ID 重复、标题无效或正文为空');
    ids.add(id);
    return { id, title, content };
  });
}

function searchTerms(text) {
  const lower = text.toLowerCase();
  const terms = new Set(lower.match(/[a-z0-9_.-]{2,}/gu) ?? []);
  for (const run of text.match(/[\p{Script=Han}]{2,}/gu) ?? []) {
    for (let i = 0; i < run.length - 1; i++) terms.add(run.slice(i, i + 2));
  }
  return [...terms];
}

export function retrieve(question, documents) {
  const terms = searchTerms(question);
  const countTerm = (text, term) => {
    let count = 0;
    let index = 0;
    while ((index = text.indexOf(term, index)) !== -1) {
      count += 1;
      index += term.length;
    }
    return count;
  };
  const chunks = [];
  for (const document of documents) {
    for (let start = 0; start < document.content.length; start += 1000) {
      const content = document.content.slice(start, start + 1400);
      chunks.push({
        sourceId: document.id,
        title: document.title,
        content,
        text: content.toLowerCase(),
        titleText: document.title.toLowerCase(),
      });
    }
  }
  const frequencies = new Map();
  for (const chunk of chunks) {
    for (const term of terms) {
      if (chunk.text.includes(term) || chunk.titleText.includes(term)) {
        frequencies.set(term, (frequencies.get(term) || 0) + 1);
      }
    }
  }
  const scored = [];
  for (const chunk of chunks) {
    const matched = terms.filter(term => chunk.text.includes(term) || chunk.titleText.includes(term));
    if (!matched.length) continue;
    const score = matched.reduce((total, term) => {
      const frequency = frequencies.get(term) || 1;
      const idf = Math.log(1 + (chunks.length + 1) / (frequency + 1));
      const titleBoost = chunk.titleText.includes(term) ? 1.3 : 1;
      const occurrences = countTerm(chunk.text, term);
      const tfWeight = 1 + Math.log2(1 + occurrences);
      return total + idf * tfWeight * titleBoost;
    }, 0);
    scored.push({ sourceId: chunk.sourceId, title: chunk.title, content: chunk.content, score });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, 16);
}
