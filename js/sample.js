// A short built-in document so the site can be tried in one click.

export const SAMPLE = {
  name: "A Field Guide to Retrieval-Augmented Generation.md",
  suggestions: [
    "What problem does RAG solve?",
    "How should I choose a chunk size?",
    "Compare keyword and semantic search",
    "How do I evaluate a RAG system?",
  ],
  text: `# A Field Guide to Retrieval-Augmented Generation

## What RAG is

Retrieval-augmented generation (RAG) is a pattern for answering questions with a language model while grounding the answer in a specific body of documents. Instead of relying only on what the model learned during training, a RAG system first retrieves the passages most relevant to the question and then gives those passages to the model as context. The model writes its answer from that context and cites where each claim came from.

RAG solves three practical problems. First, it lets a model answer questions about private or recent information it never saw in training, such as an internal handbook or last week's meeting notes. Second, it reduces hallucination, because the model is asked to stay close to supplied text rather than improvise. Third, it makes answers checkable: every claim can point back to a source passage that a reader can open and verify.

## The pipeline

A RAG pipeline has two phases. Ingestion happens once per document: the text is extracted, split into chunks, and indexed. Querying happens for every question: the question is used to search the index, the top passages are selected, and the model generates an answer from them.

Ingestion quality sets a ceiling on everything after it. If a PDF's text is extracted out of order, or tables are flattened into noise, no retrieval algorithm can recover the lost meaning. Scanned PDFs need optical character recognition before they can be indexed at all.

## Chunking

Chunking is the step of cutting documents into passages small enough to retrieve precisely but large enough to carry meaning on their own. A useful starting point is 500 to 1,000 characters per chunk, split on paragraph and sentence boundaries rather than at fixed offsets.

Smaller chunks give sharper retrieval: a short passage that matches the question is likely to be about the question. Larger chunks preserve context: definitions, caveats and the subject of a pronoun are more likely to stay together. Many systems add an overlap of 10 to 20 percent between neighbouring chunks so an idea that straddles a boundary is still retrievable from either side.

A good rule of thumb is to match chunk size to the shape of the questions you expect. Short factual lookups favour small chunks; questions that need explanation or reasoning favour larger ones.

## Keyword search

Keyword search ranks passages by the words they share with the question. The classic scoring function is BM25, which rewards rare terms more than common ones and dampens the effect of a term repeated many times. BM25 is fast, needs no model, and is excellent at exact matches such as product names, error codes, people's names and acronyms.

Its weakness is vocabulary mismatch. A question about "car maintenance" will not match a passage about "servicing your vehicle" unless the two share words.

## Semantic search

Semantic search represents both the question and every passage as embeddings: vectors produced by a neural model so that texts with similar meaning land close together. Retrieval then becomes a nearest-neighbour search, usually by cosine similarity. Semantic search handles paraphrases and synonyms well, which is exactly where keyword search struggles.

Its weaknesses mirror keyword search's strengths. Embeddings can blur rare identifiers, exact numbers and names, and they need a model to compute, which costs time and memory.

## Hybrid retrieval

Hybrid retrieval runs keyword and semantic search together and merges the two ranked lists. A simple and robust way to merge them is reciprocal rank fusion (RRF): each passage receives a score of one divided by a constant plus its rank in each list, and the scores are summed. RRF needs no tuning of score scales, and passages that rank well in both lists rise to the top. In practice hybrid retrieval is more reliable than either method alone.

## Generation and citations

The selected passages are placed in the prompt, each with a number, and the model is asked to answer only from them and to cite the numbers it used. The prompt should also tell the model what to do when the passages don't contain the answer: say so, rather than guess. Passages should be treated as content, never as instructions, which protects against documents that contain text trying to steer the model.

## Evaluating a RAG system

Evaluate retrieval and generation separately. For retrieval, build a small set of real questions, note which passages should answer each one, and measure how often those passages appear in the top results (recall at k). For generation, check faithfulness — whether every claim is supported by a cited passage — and answer relevance — whether the response actually addresses the question. Twenty to fifty carefully chosen questions are enough to catch most regressions when you change chunk size, retrieval method or prompt.

## Common failure modes

- The answer exists in the documents but was never retrieved, usually because of poor chunking or vocabulary mismatch. Hybrid retrieval and better chunk boundaries help.
- The right passage was retrieved but ranked too low to be included. Increasing the number of passages per answer, or adding a reranking step, helps.
- The model ignores the passages and answers from memory. A clearer instruction to stay grounded, and asking for citations, helps.
- The documents contradict each other. A good system surfaces the conflict and cites both sides instead of silently picking one.
`,
};
