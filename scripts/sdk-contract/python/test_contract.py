"""SDK contract test: the Python SDK (ownsend-python, a sibling checkout) against this Worker's real server, served by
wrangler dev. Run with scripts/sdk-contract-python.sh; it is not part of the normal suite."""

from __future__ import annotations

import asyncio
import json
import os
import time
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any

import httpx
import pytest
from ownsend import AsyncOwnsend, Ownsend, OwnsendError, WebhookVerificationError, normalize_base_url, webhooks

BASE = os.environ["OWNSEND_CONTRACT_BASE_URL"]
SEED: dict[str, Any] = json.loads(os.environ["OWNSEND_CONTRACT_SEED"])
FROM = "Shop <orders@a.example.com>"


def client(key: str = "") -> Ownsend:
    return Ownsend(key or SEED["key"], base_url=BASE)


def sent() -> list[Any]:
    """What reached Cloudflare's send endpoint so far (the stand-in for it records every call)."""
    r: list[Any] = httpx.get(f"{BASE}/__contract/sent").json()
    return r


def k(name: str) -> str:
    return f"{name}-{uuid.uuid4()}"


def test_normalises_the_base_url_the_server_answers_on() -> None:
    assert normalize_base_url(BASE) == f"{BASE}/api"
    assert client().base_url == f"{BASE}/api"


def test_send_with_bytes_and_an_idempotency_key_and_a_retry_is_replayed_not_resent() -> None:
    os_ = client()
    before = len(sent())
    key = k("order")
    email: Any = {
        "from": FROM,
        "to": "ann@example.org",
        "reply_to": "help@a.example.com",
        "subject": "Reçu — café",
        "html": "<p>Thanks</p>",
        "text": "Thanks",
        "tags": [{"name": "order", "value": "1"}],
        "headers": {"X-Order": "1"},
        "attachments": [{"filename": "r.txt", "content": b"receipt", "content_type": "text/plain"}],
    }
    r = os_.emails.send(email, idempotency_key=key)
    assert r["id"].startswith("em_") and isinstance(r["message_id"], str) and "replayed" not in r
    calls = sent()[before:]
    assert len(calls) == 1
    assert calls[0]["reply_to"] == "help@a.example.com"
    assert calls[0]["subject"] == "Reçu — café"
    assert (calls[0]["attachments"][0]["filename"], calls[0]["attachments"][0]["content"]) == ("r.txt", "cmVjZWlwdA==")
    again = os_.emails.send(email, idempotency_key=key)
    assert (again["id"], again.get("replayed")) == (r["id"], True)
    assert len(sent()) == before + 1
    with pytest.raises(OwnsendError) as e:
        os_.emails.send({**email, "subject": "Other"}, idempotency_key=key)
    assert (e.value.status_code, e.value.name) == (409, "invalid_idempotent_request")
    assert e.value.request_id

    got = os_.emails.get(r["id"])
    assert (got["object"], got["id"], got["from"], got["to"], got["subject"]) == (
        "email",
        r["id"],
        FROM,
        ["ann@example.org"],
        "Reçu — café",
    )
    assert [(x["address"], x["field"]) for x in got["ownsend"]["recipients"]] == [("ann@example.org", "to")]


def test_schedule_reschedule_with_words_and_a_datetime_cancel_then_a_canceled_email_cannot_be_rescheduled() -> None:
    os_ = client()
    before = len(sent())
    r = os_.emails.send(
        {"from": "orders@a.example.com", "to": "ann@example.org", "subject": "Later", "text": "t", "scheduled_at": "in 1 hour"}
    )
    assert "message_id" not in r
    assert len(sent()) == before
    got = os_.emails.get(r["id"])
    assert got["last_event"] == "scheduled" and isinstance(got["scheduled_at"], str)
    assert os_.emails.update(r["id"], scheduled_at="in 2 hours") == {"object": "email", "id": r["id"]}
    # A datetime in another timezone reaches the server as the same instant.
    at = (datetime.now(timezone.utc) + timedelta(hours=3)).astimezone(timezone(timedelta(hours=-5))).replace(microsecond=0)
    os_.emails.update(r["id"], scheduled_at=at)
    stored = datetime.fromisoformat(str(os_.emails.get(r["id"])["scheduled_at"]).replace("Z", "+00:00"))
    assert stored == at
    assert os_.emails.cancel(r["id"]) == {"object": "email", "id": r["id"]}
    assert os_.emails.get(r["id"])["last_event"] == "canceled"
    with pytest.raises(OwnsendError) as e:
        os_.emails.update(r["id"], scheduled_at="in 1 hour")
    assert (e.value.status_code, e.value.name) == (422, "validation_error")


def test_batch_strict_refuses_the_whole_batch_and_permissive_sends_the_good_ones_and_lists_the_bad() -> None:
    os_ = client()
    good: Any = {"from": "orders@a.example.com", "to": "ann@example.org", "subject": "B", "text": "t"}
    bad: Any = {"from": "orders@elsewhere.example", "to": "bo@example.org", "subject": "B", "text": "t"}
    before = len(sent())
    with pytest.raises(OwnsendError) as e:
        os_.batch.send([good, bad])
    assert (e.value.status_code, e.value.name) == (403, "forbidden_sender")
    assert e.value.message.startswith("emails[1]")
    key = k("batch")
    batch = [good, bad, {**good, "reply_to": "help@a.example.com"}]
    perm = os_.batch.send(batch, validation="permissive", idempotency_key=key)
    assert len(perm["data"]) == 2
    assert [x["index"] for x in perm["errors"]] == [1] and isinstance(perm["errors"][0]["message"], str)
    # A batch is answered at once and handed to Cloudflare from the queue, a few seconds later.
    ids = {d["id"] for d in perm["data"]}
    deadline = time.monotonic() + 30
    while len(sent()) < before + 2 and time.monotonic() < deadline:
        time.sleep(0.5)
    assert {c["headers"]["X-Ownsend-Id"] for c in sent()[before:]} == ids
    assert [c.get("reply_to") for c in sent()[before:]].count("help@a.example.com") == 1
    replay = os_.batch.send(batch, validation="permissive", idempotency_key=key)
    assert [d["id"] for d in replay["data"]] == [d["id"] for d in perm["data"]]
    # Longer than the queue waits before delivering: neither the refused batch nor the replay sent anything more.
    time.sleep(7)
    assert len(sent()) == before + 2


def test_a_published_template_sends_by_alias_with_variables() -> None:
    os_ = client()
    before = len(sent())
    os_.emails.send({"to": "ann@example.org", "template": {"id": "welcome", "variables": {"NAME": "Ann"}}})
    assert sent()[before]["subject"] == "Hi Ann"
    with pytest.raises(OwnsendError) as e:
        os_.emails.send({"to": "ann@example.org", "template": {"id": "welcome"}})
    assert (e.value.status_code, e.value.name) == (422, "validation_error")


def test_a_sandbox_key_same_api_nothing_reaches_cloudflare_and_get_says_sandbox() -> None:
    os_ = client(SEED["test_key"])
    before = len(sent())
    r = os_.emails.send({"from": "orders@a.example.com", "to": "ann@example.org", "subject": "S", "text": "t"})
    assert len(sent()) == before
    assert os_.emails.get(r["id"]).get("sandbox") is True


def test_errors_a_bad_key_an_unknown_email_and_an_unknown_field_named() -> None:
    with pytest.raises(OwnsendError) as e:
        client("os_live_00000000_" + "x" * 43).emails.get("em_x")
    assert (e.value.status_code, e.value.name) == (401, "invalid_api_key")
    with pytest.raises(OwnsendError) as e:
        client().emails.get("em_nope")
    assert (e.value.status_code, e.value.name) == (404, "not_found")
    unknown: Any = {"from": "orders@a.example.com", "to": "ann@example.org", "subject": "s", "text": "t", "bogus": 1}
    with pytest.raises(OwnsendError, match="bogus") as e:
        client().emails.send(unknown)
    assert (e.value.status_code, e.value.name) == (422, "validation_error")


def test_an_address_that_serves_something_else_is_application_error_and_nothing_listening_is_network_error() -> None:
    # A path of this server that is not Ownsend's API answers in plain text.
    with Ownsend(SEED["key"], base_url=f"{BASE}/__contract") as wrong, pytest.raises(OwnsendError) as e:
        wrong.emails.get("em_x")
    assert (e.value.status_code, e.value.name) == (404, "application_error")
    with Ownsend(SEED["key"], base_url="http://127.0.0.1:9", timeout=2) as nobody, pytest.raises(OwnsendError) as e:
        nobody.emails.get("em_x")
    assert (e.value.status_code, e.value.name) == (None, "network_error")


def test_inbound_list_poll_get_raw_and_an_attachment() -> None:
    ids: list[str] = SEED["inbound"]
    os_ = client()
    page = os_.inbound.list(limit=2)
    assert (page["object"], page["has_more"]) == ("list", True)
    assert [m["id"] for m in page["data"]] == [ids[2], ids[1]]
    older = os_.inbound.list(limit=2, before=page["data"][-1]["cursor"])
    assert [m["id"] for m in older["data"]] == [ids[0]]
    poll = os_.inbound.poll("ic_0", limit=2)
    assert [m["id"] for m in poll] == ids
    nothing_new = os_.inbound.poll(poll.cursor)
    assert list(nothing_new) == []
    assert nothing_new.cursor == poll.cursor

    full = os_.inbound.get(ids[0])
    assert (full["object"], full["id"], full["subject"]) == ("inbound", ids[0], "m0")
    assert [(a["n"], a["filename"]) for a in full["attachments"]] == [(0, "cv.txt")]
    raw = os_.inbound.raw(ids[0])
    assert "Subject: m0" in raw.content.decode()
    att = os_.inbound.attachment(ids[0], 0)
    assert (att.filename, att.content) == ("cv.txt", b"my cv")
    with pytest.raises(OwnsendError) as e:
        os_.inbound.get("in_nope")
    assert (e.value.status_code, e.value.name) == (404, "not_found")


def test_webhooks_the_sdk_verifies_what_the_server_signs_during_a_rotation_too_and_refuses_a_tampered_body() -> None:
    now = datetime.now(timezone.utc).isoformat()
    body = json.dumps(
        {
            "type": "email.delivered",
            "id": "evt_1",
            "created_at": now,
            "api_version": "2026-12-01",
            "data": {
                "email": {"id": "em_1", "subject": "Reçu — café"},
                "recipient": {"address": "ann@example.org", "status": "delivered", "terminal": True, "reason": None, "at": now},
            },
        },
        ensure_ascii=False,
    )
    header = httpx.post(f"{BASE}/__contract/sign", json={"secrets": ["whsec_old", "whsec_new"], "body": body}).json()["header"]
    event: Any = webhooks.verify(body, header, "whsec_new")
    assert event["data"]["recipient"]["status"] == "delivered"
    assert webhooks.verify(body.encode("utf-8"), header, "whsec_old")["type"] == "email.delivered"
    with pytest.raises(WebhookVerificationError):
        webhooks.verify(body.replace("delivered", "bounced"), header, "whsec_new")
    with pytest.raises(WebhookVerificationError):
        webhooks.verify(body, header, "whsec_other")


def test_the_asyncio_client_against_the_server() -> None:
    ids: list[str] = SEED["inbound"]

    async def run() -> None:
        async with AsyncOwnsend(SEED["key"], base_url=BASE) as os_:
            key = k("async")
            email: Any = {
                "from": FROM,
                "to": ["ann@example.org"],
                "cc": "bo@example.org",
                "subject": "A",
                "text": "t",
                "attachments": [{"filename": "a.bin", "content": bytearray(b"\xff\x00")}],
            }
            r = await os_.emails.send(email, idempotency_key=key)
            assert (await os_.emails.send(email, idempotency_key=key)).get("replayed") is True
            got = await os_.emails.get(r["id"])
            assert sorted((x["address"], x["field"]) for x in got["ownsend"]["recipients"]) == [
                ("ann@example.org", "to"),
                ("bo@example.org", "cc"),
            ]
            later = await os_.emails.send(
                {
                    "from": FROM,
                    "to": "ann@example.org",
                    "subject": "L",
                    "text": "t",
                    "scheduled_at": datetime.now(timezone.utc) + timedelta(hours=1),
                }
            )
            await os_.emails.update(later["id"], scheduled_at="in 2 hours")
            await os_.emails.cancel(later["id"])
            assert (await os_.emails.get(later["id"]))["last_event"] == "canceled"
            result = await os_.batch.send([{"from": FROM, "to": "ann@example.org", "subject": "B", "text": "t"}], validation="permissive")
            assert len(result["data"]) == 1 and result["errors"] == []
            poll = os_.inbound.poll("ic_0", limit=2)
            assert [m["id"] async for m in poll] == ids
            att = await os_.inbound.attachment(ids[0], 0)
            assert (att.filename, att.content) == ("cv.txt", b"my cv")
            assert "Subject: m0" in (await os_.inbound.raw(ids[0])).content.decode()
            with pytest.raises(OwnsendError) as e:
                await os_.emails.get("em_nope")
            assert (e.value.status_code, e.value.name) == (404, "not_found")

    asyncio.run(run())
