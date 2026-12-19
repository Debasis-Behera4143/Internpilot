"""Unit tests for embedding caching, similarity math, and offline fallback."""

import numpy as np
from backend.ai.embedder import (
    embed_student,
    embed_opportunity,
    calculate_similarity,
    warm_opportunity_embeddings,
    _fallback_pseudo_embedding,
    clear_embedding_caches
)
from backend.models.student import Student
from backend.models.opportunity import Opportunity


def test_batch_warming_populates_single_embedding_cache(monkeypatch):
    batches = []

    class Model:
        def encode(self, texts, **kwargs):
            assert isinstance(texts, list)
            batches.append(texts)
            return np.array([np.full(384, index) for index, _ in enumerate(texts)])

    monkeypatch.setattr("backend.ai.embedder.get_model", Model)
    jobs = [
        Opportunity(id=f"batch-{index}", title=f"Engineer {index}", apply_url="https://example.com")
        for index in range(35)
    ]
    clear_embedding_caches()
    try:
        warm_opportunity_embeddings(jobs)
        warm_opportunity_embeddings(jobs)
        assert [len(batch) for batch in batches] == [32, 3]
        assert embed_opportunity(jobs[1]).dtype == np.float32
        assert np.all(embed_opportunity(jobs[33]) == 1)
    finally:
        clear_embedding_caches()


def test_embedding_caching():
    """Verify that repeated opportunity embedding calls utilize the in-memory cache."""
    clear_embedding_caches()
    opp = Opportunity(
        id="test-cache-1",
        title="Software Engineer Intern",
        company="Cache Corp",
        skills=["Python", "FastAPI"],
        apply_url="https://example.com"
    )

    vec1 = embed_opportunity(opp)
    vec2 = embed_opportunity(opp)

    assert isinstance(vec1, np.ndarray)
    assert vec1.shape == (384,)
    # Verify cached instance is identical
    assert vec1 is vec2

    clear_embedding_caches()
    warm_opportunity_embeddings([opp])
    np.testing.assert_allclose(embed_opportunity(opp), vec1, rtol=1e-4, atol=1e-6)


def test_calculate_similarity_bounds():
    """Verify cosine similarity produces values strictly in [0.0, 1.0]."""
    v1 = np.ones(384, dtype=np.float32)
    v2 = np.ones(384, dtype=np.float32)
    sim_identical = calculate_similarity(v1, v2)
    assert round(sim_identical, 4) == 1.0

    v3 = np.zeros(384, dtype=np.float32)
    sim_zero = calculate_similarity(v1, v3)
    assert sim_zero == 0.0


def test_fallback_pseudo_embedding():
    """Verify fallback embedding generates deterministic 384-dim normalized vector."""
    vec1 = _fallback_pseudo_embedding("Python Machine Learning")
    vec2 = _fallback_pseudo_embedding("Python Machine Learning")

    assert vec1.shape == (384,)
    assert np.allclose(vec1, vec2)
    assert np.isclose(np.linalg.norm(vec1), 1.0)
