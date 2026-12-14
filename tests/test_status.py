from __future__ import annotations

import pytest

from app import pipeline, store

VALID_URL = "https://www.youtube.com/watch?v=jNQXAC9IVRw"


def test_health_uses_the_standard_envelope(client):
    response = client.get("/health")
    assert response.status_code in (200, 503)
    body = response.json()
    assert set(body) == {"ok", "job_id", "status", "data", "error", "next_action"}
    assert isinstance(body["data"]["ffmpeg"], bool)
    assert isinstance(body["data"]["ytdlp"], bool)
    assert body["ok"] is (body["error"] is None)


def test_status_machine_rejects_illegal_jumps():
    assert store.can_transition("created", "fetched")
    assert not store.can_transition("created", "approved")
    assert not store.can_transition("awaiting_review", "ready")
    assert store.can_transition("approved", "composing")
    assert store.can_transition("composing", "ready")


def test_transition_is_compare_and_set_and_compose_requires_approval():
    job = store.create_job(VALID_URL)
    assert job["status"] == "created"
    assert store.transition(job["id"], {"created"}, "fetched")
    assert store.transition(job["id"], {"fetched"}, "awaiting_review")
    # Compose is not a legal transition before approval.
    with pytest.raises(ValueError):
        store.transition(job["id"], {"awaiting_review"}, "composing")
    # Stale compare-and-set fails instead of blindly updating.
    assert not store.transition(job["id"], {"created"}, "fetched")
    assert store.transition(job["id"], {"awaiting_review"}, "approved")
    assert store.transition(job["id"], {"approved"}, "composing")
    assert store.transition(job["id"], {"composing"}, "ready")
    final = store.get_job(job["id"])
    assert final is not None and final["status"] == "ready"


def test_api_happy_path_cannot_compose_before_approve(client, fake_pipeline):
    response = client.post("/jobs", json={"url": VALID_URL})
    assert response.status_code == 200, response.text
    body = response.json()
    assert set(body) == {"ok", "job_id", "status", "data", "error", "next_action"}
    assert body["ok"] is True
    assert body["status"] == "awaiting_review"
    job_id = body["job_id"]
    assert f"/jobs/{job_id}/approve-audio" in body["next_action"]
    assert body["data"]["files"]["thumbnail"].endswith("thumb.jpg")
    assert body["data"]["files"]["processed_audio"].endswith("processed.mp3")
    assert body["data"]["ready_for_upload"] is False

    blocked = client.post(f"/jobs/{job_id}/compose", json={"overlays": []})
    assert blocked.status_code == 409, blocked.text
    blocked_body = blocked.json()
    assert blocked_body["ok"] is False
    assert blocked_body["error"]["code"] == "INVALID_STATE"
    assert f"/jobs/{job_id}/approve-audio" in blocked_body["next_action"]

    approved = client.post(f"/jobs/{job_id}/approve-audio")
    assert approved.status_code == 200, approved.text
    assert approved.json()["status"] == "approved"
    assert approved.json()["data"]["approved"] is True
    assert f"/jobs/{job_id}/compose" in approved.json()["next_action"]

    composed = client.post(
        f"/jobs/{job_id}/compose",
        json={
            "overlays": [
                {
                    "text": "@MyChannel",
                    "preset": "bottom-right",
                    "size": 36,
                    "color": "white@0.6",
                    "start": 0,
                    "end": "duration",
                }
            ]
        },
    )
    assert composed.status_code == 200, composed.text
    composed_body = composed.json()
    assert composed_body["status"] == "ready"
    assert composed_body["data"]["ready_for_upload"] is True
    assert composed_body["data"]["overlays"][0]["text"] == "@MyChannel"
    assert composed_body["next_action"] == f"GET /jobs/{job_id}/download"

    state = client.get(f"/jobs/{job_id}")
    assert state.status_code == 200
    assert state.json()["status"] == "ready"

    download = client.get(f"/jobs/{job_id}/download")
    assert download.status_code == 200
    assert download.headers["content-disposition"].startswith("attachment;")
    assert "Test Song" in download.headers["content-disposition"]

    partial = client.get(f"/jobs/{job_id}/preview", headers={"Range": "bytes=0-3"})
    assert partial.status_code == 206
    assert partial.headers["content-range"].startswith("bytes 0-3/")
    assert len(partial.content) == 4


def test_reprocess_audio_is_allowed_until_approval(client, fake_pipeline):
    response = client.post("/jobs", json={"url": VALID_URL})
    job_id = response.json()["job_id"]
    processed = client.post(
        f"/jobs/{job_id}/process-audio",
        json={"slow": 0.75, "reverb": {"in_gain": 0.7, "out_gain": 0.8, "delays": [900], "decays": [0.2]}},
    )
    assert processed.status_code == 200, processed.text
    assert processed.json()["status"] == "awaiting_review"
    assert processed.json()["data"]["slow"] == 0.75
    assert processed.json()["data"]["reverb"]["delays"] == [900]

    approved = client.post(f"/jobs/{job_id}/approve-audio")
    assert approved.status_code == 200

    too_late = client.post(f"/jobs/{job_id}/process-audio", json={"slow": 0.8})
    assert too_late.status_code == 409
    assert too_late.json()["error"]["code"] == "INVALID_STATE"


def test_invalid_url_returns_error_envelope_without_job(client):
    response = client.post("/jobs", json={"url": "https://evil.example/watch?v=jNQXAC9IVRw"})
    assert response.status_code == 400
    body = response.json()
    assert body["ok"] is False
    assert body["job_id"] is None
    assert body["error"]["code"] == "INVALID_URL"
    assert body["next_action"].startswith("POST /jobs")


def test_fetch_failure_marks_job_failed(client, monkeypatch):
    def exploding_fetch(job_id, url):
        raise pipeline.PipelineError("DOWNLOAD_FAILED", "video is unavailable")

    monkeypatch.setattr(pipeline, "fetch_media", exploding_fetch)
    response = client.post("/jobs", json={"url": VALID_URL})
    assert response.status_code == 502
    body = response.json()
    assert body["ok"] is False
    assert body["status"] == "failed"
    assert body["error"]["code"] == "DOWNLOAD_FAILED"
    assert body["job_id"]
    assert "DELETE" in body["next_action"]

    state = client.get(f"/jobs/{body['job_id']}")
    assert state.status_code == 200
    assert state.json()["ok"] is False
    assert state.json()["status"] == "failed"


def test_compose_never_sticks_in_composing_if_final_transition_is_lost(
    client, fake_pipeline, monkeypatch
):
    response = client.post("/jobs", json={"url": VALID_URL})
    job_id = response.json()["job_id"]
    assert client.post(f"/jobs/{job_id}/approve-audio").status_code == 200

    real_transition = store.transition

    def flaky_transition(job, from_statuses, to_status, **fields):
        if to_status == "ready":
            return False
        return real_transition(job, from_statuses, to_status, **fields)

    monkeypatch.setattr(store, "transition", flaky_transition)
    composed = client.post(f"/jobs/{job_id}/compose", json={})
    assert composed.status_code == 200, composed.text
    assert composed.json()["status"] == "ready"
    assert store.get_job(job_id)["status"] == "ready"


def test_approve_is_idempotent_and_delete_cleans_files(client, fake_pipeline):
    response = client.post("/jobs", json={"url": VALID_URL})
    job_id = response.json()["job_id"]
    first = client.post(f"/jobs/{job_id}/approve-audio")
    second = client.post(f"/jobs/{job_id}/approve-audio")
    assert first.status_code == 200 and second.status_code == 200
    assert second.json()["status"] == "approved"

    deleted = client.delete(f"/jobs/{job_id}")
    assert deleted.status_code == 200, deleted.text
    assert deleted.json()["data"]["deleted"] is True
    assert client.get(f"/jobs/{job_id}").status_code == 404
    assert not pipeline.job_dir(job_id).exists()
