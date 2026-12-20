"""Bake one Hugging Face model into the image at a pinned revision (build time only).

  fetch-models.py <embed|rerank> <repo> <revision> <dest dir>

Only what sentence-transformers loads on the CPU is kept (safetensors weights,
tokenizer, configs) — no ONNX/OpenVINO/Flax/PyTorch-bin duplicates. The model
is loaded once to prove it works and to print its output size.
"""
import sys
import time

from huggingface_hub import snapshot_download

kind, repo, revision, dest = sys.argv[1:5]
snapshot_download(
    repo_id=repo, revision=revision, local_dir=dest,
    allow_patterns=["*.json", "model.safetensors", "*.txt", "*.model", "1_Pooling/*", "2_Normalize/*", "2_Dense/*"],
)
t = time.time()
if kind == "embed":
    from sentence_transformers import SentenceTransformer
    m = SentenceTransformer(dest, device="cpu")
    dim = m.get_sentence_embedding_dimension()
    assert dim and dim <= 2000, f"{repo}: {dim} dimensions (pgvector HNSW indexes at most 2000)"
    m.encode(["warm-up"])
    print(f"[fetch-models] {repo}@{revision[:12]}: {dim} dims, loaded in {time.time() - t:.1f}s")
else:
    from sentence_transformers import CrossEncoder
    m = CrossEncoder(dest, device="cpu")
    m.predict([("query", "document")])
    print(f"[fetch-models] {repo}@{revision[:12]}: reranker loaded in {time.time() - t:.1f}s")
