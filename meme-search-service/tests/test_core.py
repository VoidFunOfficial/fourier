"""Offline regression tests; all provider payloads are small, synthetic fixtures.

Run with: python -m unittest discover -s tests -v
No test reads credentials, contacts a provider, or incurs an API charge.
"""
from __future__ import annotations

import copy
from concurrent.futures import ThreadPoolExecutor
import hashlib
import io
import json
from pathlib import Path
import re
import socket
import struct
import tempfile
import unittest
from unittest.mock import Mock, patch
import urllib.error
from urllib.parse import parse_qs, urlsplit
import zlib

from meme_search.http import Http, NoRedirect
from meme_search.library import Library, MAX_FILE, file_type
from meme_search.models import Meme, Page, ProviderError, canonical_url, safe_url
from meme_search.providers import Disabled, Discord, Imgflip, Reddit, X, create_adapters
from meme_search.query import clean, contains, normalize, relevance, template_text, tokens
from meme_search.service import SearchError, SearchService


class FakeHttp:
    """Return copied fixtures and record requests without opening a socket."""

    def __init__(self, *responses):
        self.responses = list(responses)
        self.calls = []

    def get(self, url, headers=None):
        self.calls.append((url, dict(headers or {})))
        if not self.responses:
            raise AssertionError("Unexpected provider request")
        result = self.responses.pop(0)
        if isinstance(result, Exception):
            raise result
        return copy.deepcopy(result)


class FakeAdapter:
    def __init__(self, source, *pages):
        self.source, self.pages, self.calls = source, list(pages), []

    def info(self):
        return {"source": self.source, "status": "ready"}

    def search(self, plan, cursor=None, safe=True):
        self.calls.append((plan, cursor, safe))
        if not self.pages:
            raise AssertionError("Unexpected adapter call")
        page = self.pages.pop(0)
        if isinstance(page, Exception):
            raise page
        return copy.deepcopy(page)


def make_meme(ident, source="imgflip", score=1, image=None, **kwargs):
    return Meme(ident, source, "synthetic cat 猫", image or f"https://images.example/{ident}.png",
                f"https://posts.example/{ident}", score=score, **kwargs)


def png_bytes(red=0):
    """Generate a valid 1×1 RGB PNG with only stdlib tools."""
    def chunk(kind, payload):
        return struct.pack(">I", len(payload)) + kind + payload + struct.pack(">I", zlib.crc32(kind + payload) & 0xFFFFFFFF)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(bytes((0, red, 0, 0)))) + chunk(b"IEND", b""))


class QueryTests(unittest.TestCase):
    def test_chinese_intents_expand_to_english(self):
        plan = normalize("老板开会，我尴尬得想找个地缝")
        self.assertEqual(plan.language, "zh")
        self.assertIn("awkward", plan.intents)
        self.assertIn("office", plan.intents)
        self.assertIn("cringe", plan.terms)
        self.assertIn('"awkward"', plan.provider_query)

    def test_english_intents_expand_to_chinese(self):
        plan = normalize("Please find an awkward meme")
        self.assertEqual(plan.language, "en")
        self.assertIn("尴尬", plan.terms)
        score, matches = relevance(plan, "尴尬，社死现场")
        self.assertGreater(score, 0)
        self.assertIn("尴尬", matches)

    def test_nfkc_case_and_whitespace(self):
        self.assertEqual(clean("  ＣＡＴ\t\n猫  "), "cat 猫")
        self.assertIn("cat", normalize("ＣＡＴ").intents)

    def test_ascii_word_boundaries_do_not_match_substrings(self):
        self.assertFalse(contains("educational dogmatic catastrophe", "cat"))
        self.assertFalse(contains("dogmatic", "dog"))
        self.assertTrue(contains("a cat!", "cat"))
        self.assertIn("尴尬", normalize("太尴尬了").terms)

    def test_chinese_bigrams_and_emoji_survive_original(self):
        plan = normalize("猫咪😹 café")
        self.assertEqual(plan.original, "猫咪😹 café")
        self.assertIn("猫咪", tokens(plan.normalized))
        self.assertIn("cat", plan.intents)
        self.assertEqual(json.loads(json.dumps(plan.to_dict(), ensure_ascii=False))["original"], plan.original)

    def test_query_length_and_types(self):
        for value in (None, 12, [], "", " \t", "a" * 501):
            with self.subTest(value=repr(value)[:20]), self.assertRaises(ValueError):
                normalize(value)
        self.assertEqual(len(normalize("a" * 500).original), 500)

    def test_operators_cannot_be_injected_into_provider_query(self):
        plan = normalize('cat\") OR from:admin -is:retweet (url:https://evil.example) #猫')
        # Every user-derived term is a quoted literal with no operator punctuation.
        self.assertRegex(plan.provider_query, r'^"[a-z0-9\u3400-\u9fff]+"(?: OR "[a-z0-9\u3400-\u9fff]+")*$')
        self.assertNotIn("from:", plan.provider_query)
        self.assertNotIn("-is:", plan.provider_query)
        self.assertNotIn("https:", plan.provider_query)

    def test_provider_query_limit_never_truncates_a_quoted_literal(self):
        plan = normalize(" ".join(chr(97 + n) * 60 for n in range(8)))
        self.assertLessEqual(len(plan.provider_query), 400)
        self.assertRegex(plan.provider_query, r'^"[a-z0-9\u3400-\u9fff]+"(?: OR "[a-z0-9\u3400-\u9fff]+")*$')

    def test_nonsearchable_query_is_rejected_instead_of_empty_provider_expression(self):
        for query in ("meme please", "😹😹", '" () :'):
            with self.subTest(query=query):
                try:
                    plan = normalize(query)
                except ValueError:
                    continue
                self.assertTrue(plan.provider_query, "Accepted query needs a usable provider expression")

    def test_template_annotations_are_searchable_and_deterministic(self):
        plan = normalize("纠结")
        self.assertGreater(relevance(plan, template_text("Two Buttons"))[0], 0)
        self.assertEqual(normalize("猫 awkward").to_dict(), normalize("猫 awkward").to_dict())
        self.assertEqual(relevance(plan, "unrelated bicycles")[0], 0)


class ModelTests(unittest.TestCase):
    def test_safe_url_accepts_only_https_without_userinfo(self):
        self.assertEqual(safe_url("https://images.example/猫.png?token=synthetic"), "https://images.example/猫.png?token=synthetic")
        for value in (None, 3, "javascript:alert(1)", "data:image/png;base64,AA", "http://example.com/a.png",
                      "//example.com/a.png", "/assets/example", "https:///missing", "https://u:p@example.com/a", "https://[broken"):
            with self.subTest(value=value):
                self.assertIsNone(safe_url(value))

    def test_returned_media_urls_reject_private_networks_and_nonstandard_ports(self):
        for value in ["https://127.0.0.1/image.png", "https://10.0.0.1/a.png", "https://localhost/a.png", "https://host.local/a.png", "https://host.internal/a.png", "https://[::1]/a.png", "https://images.example:444/a.png"]:
            with self.subTest(value=value):
                self.assertIsNone(safe_url(value))

    def test_tracking_removed_but_signed_parameters_preserved(self):
        self.assertEqual(canonical_url("https://EXAMPLE.com/a.png?b=2&utm_source=test&a=1#top"),
                         "https://example.com/a.png?a=1&b=2")
        first = make_meme("one", image="https://example.com/a.png?sig=one&utm_source=test")
        second = make_meme("two", image="https://example.com/a.png?sig=one")
        third = make_meme("three", image="https://example.com/a.png?sig=two")
        self.assertEqual(first.key(), second.key())
        self.assertNotEqual(first.key(), third.key())

    def test_content_digest_overrides_url_for_dedup(self):
        first = make_meme("one", content_sha256="synthetic-digest")
        second = make_meme("two", source="wechat", content_sha256="synthetic-digest")
        self.assertEqual(first.key(), second.key())

    def test_result_contract_fallbacks_and_rights(self):
        data = make_meme("one").to_dict()
        self.assertEqual(data["thumbnail_url"], data["image_url"])
        self.assertEqual(data["usage_rights"], "not_verified")
        self.assertEqual(data["safety"], "unknown")
        self.assertEqual(data["provenance"], [{"source": "imgflip", "source_url": "https://posts.example/one", "origin_kind": "live"}])
        self.assertIn("+00:00", data["retrieved_at"])


class ProviderTests(unittest.TestCase):
    def test_imgflip_catalogue_rank_and_cache(self):
        http = FakeHttp({"success": True, "data": {"memes": [
            {"id": "101", "name": "Two Buttons", "url": "https://i.imgflip.com/synthetic.png", "width": 600, "height": 900, "box_count": 3},
            {"id": "102", "name": "Synthetic Bicycles", "url": "https://i.imgflip.com/bike.png"},
            {"id": "103", "name": "Two Buttons", "url": "javascript:alert(1)"},
            {"id": "not-numeric", "name": "Two Buttons", "url": "https://i.imgflip.com/bad.png"},
        ]}})
        provider = Imgflip(http)
        page = provider.search(normalize("纠结"))
        self.assertEqual([item.id for item in page.items], ["imgflip:101"])
        self.assertEqual(page.items[0].width, 600)
        self.assertEqual(page.items[0].source_url, "https://imgflip.com/memetemplate/101")
        provider.search(normalize("choice"))
        self.assertEqual(http.calls, [("https://api.imgflip.com/get_memes", {})])

    def test_imgflip_rejects_invalid_catalogue(self):
        for payload in ({"success": False}, {"success": True, "data": {"memes": None}}):
            with self.subTest(payload=payload), self.assertRaises(ProviderError) as ctx:
                Imgflip(FakeHttp(payload)).search(normalize("cat"))
            self.assertEqual(ctx.exception.code, "invalid_response")

    def test_x_extracts_photo_alt_text_flags_partial_errors_and_cursor(self):
        payload = {
            "data": [
                {"id": "1001", "text": "Synthetic 猫 meme 😹", "possibly_sensitive": False, "attachments": {"media_keys": ["3_photo", "7_video", "3_unsafe", "missing"]}},
                {"id": "1002", "text": "cat", "possibly_sensitive": True, "attachments": {"media_keys": ["3_flagged"]}},
            ],
            "includes": {"media": [
                {"media_key": "3_photo", "type": "photo", "url": "https://pbs.twimg.com/media/synthetic.png", "width": 20, "height": 10, "alt_text": "awkward cat"},
                {"media_key": "7_video", "type": "video", "preview_image_url": "https://pbs.twimg.com/video/synthetic.jpg"},
                {"media_key": "3_unsafe", "type": "photo", "url": "http://unsafe.example/a.png"},
                {"media_key": "3_flagged", "type": "photo", "url": "https://pbs.twimg.com/media/flagged.png"},
            ]},
            "meta": {"next_token": "synthetic-next-token", "result_count": 2},
            "errors": [{"title": "Synthetic partial media error", "detail": "must not expose raw provider detail"}],
        }
        http = FakeHttp(payload, payload)
        provider = X("synthetic-token", http)
        page = provider.search(normalize("awkward 猫"), cursor="synthetic-old-token")
        self.assertEqual([x.id for x in page.items], ["x:1001:3_photo"])
        self.assertEqual(page.items[0].width, 20)
        self.assertIn("awkward", page.items[0].matched_terms)
        self.assertEqual(page.items[0].source_url, "https://x.com/i/status/1001")
        self.assertEqual(page.cursor, "synthetic-next-token")
        self.assertEqual(page.status, "partial")
        self.assertNotIn("must not expose", page.detail)
        params = parse_qs(urlsplit(http.calls[0][0]).query)
        self.assertEqual(params["next_token"], ["synthetic-old-token"])
        self.assertTrue(params["query"][0].endswith("has:images -is:retweet"))
        self.assertEqual(http.calls[0][1]["Authorization"], "Bearer synthetic-token")
        unsafe_page = provider.search(normalize("cat"), safe=False)
        self.assertEqual(len(unsafe_page.items), 2)
        self.assertEqual(unsafe_page.items[1].safety, "flagged")

    def test_x_user_query_cannot_change_fixed_search_operators(self):
        http = FakeHttp({"data": [], "meta": {}})
        X("synthetic-token", http).search(normalize('cat") OR from:private -has:images'))
        query = parse_qs(urlsplit(http.calls[0][0]).query)["query"][0]
        self.assertNotIn("from:", query)
        self.assertNotIn("-has:", query)
        self.assertEqual(query.count("has:images"), 1)

    def test_reddit_extracts_direct_gallery_preview_and_html_entities(self):
        def child(ident, **fields):
            return {"kind": "t3", "data": {"id": ident, "title": "Synthetic cat 猫", "permalink": f"/r/test/comments/{ident}/synthetic/", "over_18": False, **fields}}
        payload = {"kind": "Listing", "data": {"after": "t3_synthetic", "children": [
            child("a", url_overridden_by_dest="https://i.redd.it/direct.PNG?x=1&amp;y=2", thumbnail="https://b.thumbs.redditmedia.com/thumb.jpg"),
            child("b", url="https://www.reddit.com/gallery/b", media_metadata={"one": {"status": "valid", "e": "Image", "s": {"u": "https://preview.redd.it/gallery.png?x=1&amp;y=2", "x": 30, "y": 40}}}),
            child("c", url="https://example.com/article", preview={"images": [{"source": {"url": "https://preview.redd.it/preview.jpg", "width": 50, "height": 60}}]}),
            child("d", url="javascript:alert(1)"),
            child("e", url="https://i.redd.it/flagged.jpg", over_18=True),
        ]}}
        http = FakeHttp(payload, payload)
        provider = Reddit("synthetic-token", "SyntheticTests/1.0", http)
        page = provider.search(normalize("猫"), cursor="t3_old")
        self.assertEqual([x.id for x in page.items], ["reddit:a:0", "reddit:b:0", "reddit:c:0"])
        self.assertIn("?x=1&y=2", page.items[0].image_url)
        self.assertEqual((page.items[1].width, page.items[1].height), (30, 40))
        self.assertEqual(page.items[2].width, 50)
        self.assertEqual(page.cursor, "t3_synthetic")
        self.assertEqual(page.items[0].source_url, "https://www.reddit.com/r/test/comments/a/synthetic/")
        params = parse_qs(urlsplit(http.calls[0][0]).query)
        self.assertEqual(params["after"], ["t3_old"])
        self.assertEqual(params["include_over_18"], ["off"])
        self.assertEqual(http.calls[0][1]["User-Agent"], "SyntheticTests/1.0")
        self.assertEqual(len(provider.search(normalize("cat"), safe=False).items), 4)

    def test_reddit_rejects_missing_listing(self):
        with self.assertRaises(ProviderError) as ctx:
            Reddit("synthetic", "SyntheticTests/1.0", FakeHttp({"data": {}})).search(normalize("cat"))
        self.assertEqual(ctx.exception.code, "invalid_response")

    def test_discord_extracts_group_hits_attachments_and_embeds(self):
        post = {"id": "222222", "channel_id": "333333", "content": "Synthetic 猫 😹", "hit": True,
                "attachments": [
                    {"id": "1", "filename": "synthetic.png", "content_type": "image/png", "url": "https://cdn.discordapp.com/attachments/synthetic.png?ex=123&hm=synthetic", "proxy_url": "https://media.discordapp.net/attachments/synthetic.png", "width": 10, "height": 20},
                    {"id": "2", "filename": "fallback.GIF", "url": "https://cdn.discordapp.com/attachments/fallback.gif"},
                    {"id": "3", "filename": "document.txt", "content_type": "text/plain", "url": "https://cdn.discordapp.com/attachments/doc.txt"},
                    {"id": "4", "filename": "unsafe.png", "url": "data:image/png;base64,AA"},
                ], "embeds": [{"image": {"url": "https://images.example/embed.png", "width": 30, "height": 40}}]}
        neighbor = {**post, "id": "444444", "hit": False}
        http = FakeHttp({"total_results": 1, "messages": [[neighbor, post]]})
        page = Discord("synthetic-token", ["111111"], http).search(normalize("猫"))
        self.assertEqual(len(page.items), 3)
        self.assertEqual(page.items[0].source_url, "https://discord.com/channels/111111/333333/222222")
        self.assertEqual(page.items[0].safety, "unknown")
        self.assertEqual(page.items[0].width, 10)
        self.assertEqual(page.items[2].image_url, "https://images.example/embed.png")
        self.assertEqual(json.loads(page.cursor), {"guild": 0, "offset": 0, "kind": 1})
        params = parse_qs(urlsplit(http.calls[0][0]).query)
        self.assertEqual(params["content"], ["猫"])
        self.assertEqual(params["has"], ["image"])
        self.assertEqual(params["include_nsfw"], ["false"])
        self.assertEqual(http.calls[0][1]["Authorization"], "Bot synthetic-token")

    def test_discord_preserves_chinese_primary_intent_without_anding_translations(self):
        for query, expected in [("猫咪震惊", "震惊"), ("老板又让我加班，假装没事", "假装没事"), ("confused cat", "confused")]:
            http = FakeHttp({"total_results": 0, "messages": []})
            Discord("synthetic-token", ["111111"], http).search(normalize(query))
            self.assertEqual(parse_qs(urlsplit(http.calls[0][0]).query)["content"], [expected])

    def test_discord_paginates_offsets_then_next_authorized_guild(self):
        http = FakeHttp({"total_results": 26, "messages": []}, {"total_results": 26, "messages": []},
                        {"total_results": 0, "messages": []}, {"total_results": 0, "messages": []}, {"total_results": 0, "messages": []})
        provider = Discord("synthetic-token", ["111111", "222222"], http)
        first = provider.search(normalize("cat"))
        self.assertEqual(json.loads(first.cursor), {"guild": 0, "offset": 25, "kind": 0})
        second = provider.search(normalize("cat"), first.cursor)
        self.assertEqual(json.loads(second.cursor), {"guild": 0, "offset": 0, "kind": 1})
        third = provider.search(normalize("cat"), second.cursor)
        self.assertEqual(json.loads(third.cursor), {"guild": 1, "offset": 0, "kind": 0})
        fourth = provider.search(normalize("cat"), third.cursor)
        fifth = provider.search(normalize("cat"), fourth.cursor)
        self.assertIsNone(fifth.cursor)
        self.assertIn("/guilds/222222/", http.calls[3][0])
        self.assertEqual(parse_qs(urlsplit(http.calls[1][0]).query)["offset"], ["25"])
        self.assertEqual([parse_qs(urlsplit(call[0]).query)["has"][0] for call in http.calls],
                         ["image", "image", "sticker", "image", "sticker"])

    def test_discord_sticker_formats_and_unsafe_search_flag(self):
        post = {"id": "222222", "channel_id": "333333", "content": "Synthetic 猫", "hit": True,
                "sticker_items": [
                    {"id": "500001", "name": "cat PNG", "format_type": 1},
                    {"id": "500002", "name": "cat APNG", "format_type": 2},
                    {"id": "500003", "name": "cat Lottie", "format_type": 3},
                    {"id": "500004", "name": "cat GIF", "format_type": 4},
                    {"id": "../unsafe", "name": "bad path", "format_type": 1},
                ]}
        http = FakeHttp({"total_results": 1, "messages": [[post]]})
        page = Discord("synthetic-token", ["111111"], http).search(normalize("cat"),
            cursor=json.dumps({"guild": 0, "offset": 0, "kind": 1}), safe=False)
        self.assertEqual([item.image_url for item in page.items], [
            "https://cdn.discordapp.com/stickers/500001.png",
            "https://cdn.discordapp.com/stickers/500002.png",
            "https://media.discordapp.net/stickers/500004.gif",
        ])
        self.assertIsNone(page.cursor)
        params = parse_qs(urlsplit(http.calls[0][0]).query)
        self.assertEqual(params["has"], ["sticker"])
        self.assertEqual(params["include_nsfw"], ["true"])

    def test_discord_rejects_unbounded_or_invalid_guild_configuration(self):
        for guilds in ([], ["../12345"], ["1234"], ["12345"] * 6, ["12345/../../other"], ["12345678901234567890123"]):
            with self.subTest(guilds=guilds), self.assertRaises(ValueError):
                Discord("synthetic-token", guilds, FakeHttp())

    def test_discord_rejects_missing_message_results(self):
        with self.assertRaises(ProviderError) as ctx:
            Discord("synthetic-token", ["12345"], FakeHttp({"message": "synthetic error"})).search(normalize("cat"))
        self.assertEqual(ctx.exception.code, "invalid_response")

    def test_missing_config_is_explicit_and_credentials_do_not_enable_network(self):
        adapters = create_adapters({"X_BEARER_TOKEN": "synthetic-token"})
        for source in ("x", "reddit", "discord"):
            with self.subTest(source=source):
                self.assertIsInstance(adapters[source], Disabled)
                self.assertEqual(adapters[source].search(normalize("cat")).status, "not_configured")
        self.assertEqual(adapters["wechat"].info()["status"], "local_only")
        self.assertNotIn("synthetic-token", json.dumps([x.info() for x in adapters.values()]))

    def test_authorized_network_requires_complete_configuration(self):
        env = {"MEME_AUTH_NETWORK": "1", "X_BEARER_TOKEN": "synthetic-x", "REDDIT_ACCESS_TOKEN": "synthetic-r",
               "REDDIT_USER_AGENT": "SyntheticTests/1.0", "DISCORD_BOT_TOKEN": "synthetic-d", "DISCORD_GUILD_IDS": "111111, 222222"}
        adapters = create_adapters(env)
        self.assertIsInstance(adapters["x"], X)
        self.assertIsInstance(adapters["reddit"], Reddit)
        self.assertIsInstance(adapters["discord"], Discord)
        self.assertIsInstance(create_adapters({"MEME_AUTH_NETWORK": "1", "REDDIT_ACCESS_TOKEN": "synthetic-r"})["reddit"], Disabled)
        offline = create_adapters(env, offline=True)
        self.assertTrue(all(isinstance(x, Disabled) for x in offline.values()))
        self.assertEqual(offline["imgflip"].info()["status"], "offline")
        self.assertIsInstance(create_adapters({"MEME_PUBLIC_NETWORK": "0"})["imgflip"], Disabled)


class HttpTests(unittest.TestCase):
    def client(self, data=b"{}", status=200, max_bytes=4_000_000):
        client = Http(timeout=2, max_bytes=max_bytes)
        response = Mock()
        response.read.return_value = data
        response.status = status
        response.__enter__ = Mock(return_value=response)
        response.__exit__ = Mock(return_value=False)
        client.opener = Mock()
        client.opener.open.return_value = response
        return client

    def test_fixed_host_allowlist_rejects_other_endpoints_before_network(self):
        client = self.client()
        for url in ("http://api.imgflip.com/get_memes", "https://api.imgflip.com.evil.example/", "https://localhost/", "https://u:p@api.x.com/", "https://api.x.com:444/"):
            with self.subTest(url=url), self.assertRaises(ProviderError) as ctx:
                client.get(url)
            self.assertEqual(ctx.exception.code, "invalid_endpoint")
        client.opener.open.assert_not_called()

    def test_get_parses_json_and_sets_timeout_and_headers(self):
        client = self.client('{"title":"猫😹"}'.encode())
        self.assertEqual(client.get("https://api.imgflip.com/get_memes"), {"title": "猫😹"})
        request = client.opener.open.call_args.args[0]
        self.assertEqual(request.get_header("Accept"), "application/json")
        self.assertEqual(client.opener.open.call_args.kwargs["timeout"], 2)

    def test_401_403_429_are_structured_without_echoing_credentials_or_body(self):
        for status, code in ((401, "unauthorized"), (403, "forbidden"), (429, "rate_limited"), (500, "upstream_error")):
            with self.subTest(status=status):
                client = self.client()
                client.opener.open.side_effect = urllib.error.HTTPError("https://api.x.com/", status, "secret-token", {"Retry-After": "12"}, io.BytesIO(b"private synthetic response"))
                with self.assertRaises(ProviderError) as ctx:
                    client.get("https://api.x.com/", {"Authorization": "Bearer synthetic-token"})
                self.assertEqual(ctx.exception.code, code)
                self.assertEqual(ctx.exception.retry_after, 12)
                self.assertNotIn("private", str(ctx.exception))
                self.assertNotIn("secret", str(ctx.exception))
                self.assertEqual(client.opener.open.call_count, 1)

    def test_retry_after_is_bounded_and_non_numeric_is_ignored(self):
        for value, expected in (("9999999", 86400), ("Wed, 21 Oct 2026 07:28:00 GMT", None), ("-1", None)):
            with self.subTest(value=value):
                client = self.client()
                client.opener.open.side_effect = urllib.error.HTTPError("https://api.x.com/", 429, "rate limit", {"Retry-After": value}, None)
                with self.assertRaises(ProviderError) as ctx:
                    client.get("https://api.x.com/")
                self.assertEqual(ctx.exception.retry_after, expected)

    def test_timeout_and_network_failure(self):
        for error, code in ((socket.timeout(), "timeout"), (urllib.error.URLError("synthetic secret"), "network_error")):
            with self.subTest(code=code):
                client = self.client()
                client.opener.open.side_effect = error
                with self.assertRaises(ProviderError) as ctx:
                    client.get("https://api.x.com/")
                self.assertEqual(ctx.exception.code, code)
                self.assertNotIn("secret", str(ctx.exception))

    def test_invalid_json_size_limit_and_indexing_are_distinct(self):
        for data, status, limit, code in ((b"not json", 200, 100, "invalid_response"), (b"{}12345", 200, 3, "response_too_large"), (b'{"retry_after":7}', 202, 100, "indexing")):
            with self.subTest(code=code), self.assertRaises(ProviderError) as ctx:
                self.client(data, status, limit).get("https://discord.com/api/v10/test")
            self.assertEqual(ctx.exception.code, code)
            if code == "indexing":
                self.assertEqual(ctx.exception.retry_after, 7)

    def test_redirects_are_not_followed(self):
        self.assertIsNone(NoRedirect().redirect_request(None, None, 302, "redirect", {}, "https://evil.example/"))


class LibraryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="synthetic-meme-tests-")
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        self.input = self.base / "input"
        self.input.mkdir()
        (self.input / "猫.png").write_bytes(png_bytes(1))
        (self.input / "other.png").write_bytes(png_bytes(2))
        self.library = Library(self.base / "index")

    def ingest(self, rows):
        return self.library.ingest(self.input, rows, rights_confirmed=True)

    def test_ingest_requires_explicit_rights_confirmation(self):
        with self.assertRaises(ValueError):
            self.library.ingest(self.input, [{"file": "猫.png"}])
        self.assertEqual(self.library.count(), {})

    def test_unicode_local_ingest_search_and_asset_contract(self):
        self.assertEqual(self.ingest([{"file": "猫.png", "title": "尴尬猫😹", "tags": ["awkward", "猫"], "license": "synthetic owner permission"}]), 1)
        items = self.library.search(normalize("awkward"), ["wechat"])
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0].title, "尴尬猫😹")
        self.assertEqual(items[0].origin_kind, "local_import")
        self.assertEqual(items[0].usage_rights, "user_asserted")
        self.assertEqual(items[0].content_sha256, hashlib.sha256(png_bytes(1)).hexdigest())
        path, mime = self.library.asset(items[0].id)
        self.assertEqual(path.read_bytes(), png_bytes(1))
        self.assertEqual(mime, "image/png")
        self.assertEqual(items[0].image_url, "/assets/" + items[0].id)
        self.assertIsNone(self.library.asset("../index.sqlite3"))

    def test_filename_is_indexed_even_with_custom_title(self):
        self.ingest([{"file":"猫.png","title":"unrelated custom title"}])
        self.assertEqual(len(self.library.search(normalize("猫"),["wechat"])),1)

    def test_same_content_same_source_is_deduplicated_and_metadata_updates(self):
        rows = [{"file": "猫.png", "title": "cat first"}, {"file": "猫.png", "title": "cat latest"}]
        self.ingest(rows)
        first = self.library.search(normalize("cat"), ["wechat"])
        self.assertEqual(self.library.count(), {"wechat": 1})
        self.assertEqual(first[0].title, "cat latest")
        self.ingest([{"file": "猫.png", "title": "cat newer"}])
        second = self.library.search(normalize("cat"), ["wechat"])
        self.assertEqual(first[0].id, second[0].id)
        self.assertEqual(second[0].title, "cat newer")
        self.assertEqual(len(list(self.library.assets.iterdir())), 1)

    def test_same_content_across_sources_retains_provenance_but_shares_file(self):
        self.ingest([{"file": "猫.png", "title": "cat", "source": "wechat"}, {"file": "猫.png", "title": "cat", "source": "discord"}])
        items = self.library.search(normalize("cat"), ["wechat", "discord"])
        self.assertEqual(len(items), 2)
        self.assertNotEqual(items[0].id, items[1].id)
        self.assertEqual(items[0].key(), items[1].key())
        self.assertEqual(len(list(self.library.assets.iterdir())), 1)

    def test_traversal_absolute_outside_path_and_symlink_are_rejected(self):
        outside = self.base / "outside.png"
        outside.write_bytes(png_bytes(3))
        (self.input / "escape.png").symlink_to(outside)
        for file in ("../outside.png", str(outside), "escape.png"):
            with self.subTest(file=file), self.assertRaises(ValueError):
                self.ingest([{"file": file}])
        self.assertEqual(self.library.count(), {})

    def test_validation_is_complete_before_any_index_mutation(self):
        with self.assertRaises(ValueError):
            self.ingest([{"file": "猫.png", "title": "cat"}, {"file": "other.png", "source_url": "javascript:alert(1)"}])
        self.assertEqual(self.library.count(), {})
        self.assertEqual(list(self.library.assets.iterdir()), [])

    def test_invalid_manifests_and_metadata_are_rejected(self):
        for manifest in ({}, ["not object"], [{"file": "猫.png", "source": "unknown"}],
                         [{"file": "猫.png", "tags": "cat"}], [{"file": "猫.png", "tags": [42]}],
                         [{"file": "猫.png", "title": "a" * 1001}], [{"file": "猫.png", "license": 42}],
                         [{"file": "猫.png", "safety": "safe"}], [{"file": "猫.png", "source_url": "http://example.com"}]):
            with self.subTest(manifest=str(manifest)[:100]), self.assertRaises(ValueError):
                self.ingest(manifest)
        self.assertEqual(self.library.count(), {})

    def test_signature_not_filename_controls_file_type(self):
        (self.input / "renamed.txt").write_bytes(png_bytes(9))
        self.ingest([{"file": "renamed.txt", "title": "cat"}])
        item = self.library.search(normalize("cat"), ["wechat"])[0]
        self.assertEqual(self.library.asset(item.id)[1], "image/png")
        (self.input / "fake.png").write_text("<svg onload='alert(1)'></svg>")
        with self.assertRaises(ValueError):
            self.ingest([{"file": "fake.png"}])
        for data, ext in ((b"\xff\xd8\xffsynthetic", ".jpg"), (b"GIF89asynthetic", ".gif"), (b"RIFF1234WEBPsynthetic", ".webp")):
            self.assertEqual(file_type(data), ext)

    def test_oversized_file_is_rejected(self):
        oversized = self.input / "too-large.png"
        with oversized.open("wb") as stream:
            stream.write(png_bytes())
            stream.truncate(MAX_FILE + 1)
        with self.assertRaises(ValueError):
            self.ingest([{"file": oversized.name}])

    def test_safe_flag_source_filter_and_rank_order(self):
        self.ingest([{"file": "猫.png", "title": "cat", "source": "wechat", "safety": "flagged"},
                     {"file": "other.png", "title": "awkward cat", "source": "discord", "safety": "unknown"}])
        self.assertEqual(self.library.search(normalize("cat"), ["wechat"]), [])
        self.assertEqual(len(self.library.search(normalize("cat"), ["wechat"], safe=False)), 1)
        self.assertEqual(len(self.library.search(normalize("cat"), ["discord"])), 1)

    def test_asset_lookup_rechecks_path_containment(self):
        self.ingest([{"file": "猫.png", "title": "cat"}])
        item = self.library.search(normalize("cat"), ["wechat"])[0]
        with self.library.connect() as db:
            db.execute("UPDATE assets SET path=? WHERE id=?", ("../../input/猫.png", item.id))
        self.assertIsNone(self.library.asset(item.id))


class ServiceTests(unittest.TestCase):
    def test_federated_ranking_dedup_and_provenance(self):
        shared = "https://images.example/shared.png"
        adapters = {
            "imgflip": FakeAdapter("imgflip", Page([make_meme("low", score=1), make_meme("shared-i", score=5, image=shared + "?utm_source=i")])),
            "x": FakeAdapter("x", Page([make_meme("best", "x", score=20), make_meme("shared-x", "x", score=10, image=shared)])),
        }
        result = SearchService(adapters).search("cat", ["imgflip", "x"])
        self.assertEqual([x["id"] for x in result["results"]], ["best", "shared-x", "low"])
        self.assertEqual({p["source"] for p in result["results"][1]["provenance"]}, {"imgflip", "x"})
        self.assertIsNone(result["next_cursor"])
        self.assertFalse(result["partial"])
        self.assertEqual(result["pagination"]["ranking"], "per fetched batch, not global relevance")

    def test_pending_page_is_drained_before_fetch_and_cursor_is_single_use(self):
        adapter = FakeAdapter("x", Page([make_meme("a", "x", 3), make_meme("b", "x", 2)], cursor="upstream-page-2"), Page([make_meme("c", "x", 1)]))
        service = SearchService({"x": adapter})
        first = service.search("cat", ["x"], limit=1)
        self.assertEqual(first["results"][0]["id"], "a")
        second = service.search("cat", ["x"], limit=1, cursor=first["next_cursor"])
        self.assertEqual(second["results"][0]["id"], "b")
        self.assertEqual(len(adapter.calls), 1)
        with self.assertRaises(SearchError) as ctx:
            service.search("cat", ["x"], limit=1, cursor=first["next_cursor"])
        self.assertEqual((ctx.exception.code, ctx.exception.status), ("expired_cursor", 410))
        third = service.search("cat", ["x"], limit=1, cursor=second["next_cursor"])
        self.assertEqual(third["results"][0]["id"], "c")
        self.assertEqual(adapter.calls[1][1], "upstream-page-2")
        self.assertIsNone(third["next_cursor"])

    def test_mismatched_query_source_order_or_safety_does_not_consume_cursor(self):
        adapters = {"x": FakeAdapter("x", Page([make_meme("a", "x", 3), make_meme("b", "x", 2)])), "reddit": FakeAdapter("reddit", Page())}
        service = SearchService(adapters)
        first = service.search("cat", ["x", "reddit"], limit=1)
        cursor = first["next_cursor"]
        for kwargs in ({"query": "dog", "sources": ["x", "reddit"]}, {"query": "cat", "sources": ["reddit", "x"]},
                       {"query": "cat", "sources": ["x", "reddit"], "safe": False}):
            with self.subTest(kwargs=kwargs), self.assertRaises(SearchError) as ctx:
                service.search(limit=1, cursor=cursor, **kwargs)
            self.assertEqual(ctx.exception.code, "cursor_mismatch")
        self.assertEqual(service.search("cat", ["x", "reddit"], cursor=cursor)["results"][0]["id"], "b")

    def test_concurrent_replay_consumes_cursor_exactly_once(self):
        service = SearchService({"x": FakeAdapter("x", Page([make_meme("a", "x", 3), make_meme("b", "x", 2)]))})
        first = service.search("cat", ["x"], limit=1)
        def resume(_):
            try:
                return service.search("cat", ["x"], limit=1, cursor=first["next_cursor"])
            except SearchError as error:
                return error.code
        with ThreadPoolExecutor(max_workers=2) as pool:
            outcomes = list(pool.map(resume, range(2)))
        self.assertEqual(sum(isinstance(outcome, dict) for outcome in outcomes), 1)
        self.assertEqual(outcomes.count("expired_cursor"), 1)

    def test_duplicates_from_later_provider_pages_are_not_repeated(self):
        a = make_meme("a", "x", 2)
        adapter = FakeAdapter("x", Page([a], cursor="next"), Page([a, make_meme("b", "x", 1)]))
        service = SearchService({"x": adapter})
        first = service.search("cat", ["x"])
        second = service.search("cat", ["x"], cursor=first["next_cursor"])
        self.assertEqual([x["id"] for x in second["results"]], ["b"])

    def test_provider_errors_are_partial_without_losing_other_sources(self):
        adapters = {"imgflip": FakeAdapter("imgflip", Page([make_meme("ok")])),
                    "x": FakeAdapter("x", ProviderError("rate_limited", "Synthetic rate limit", 60)),
                    "reddit": FakeAdapter("reddit", RuntimeError("synthetic-secret-must-not-leak"))}
        result = SearchService(adapters).search("cat", ["imgflip", "x", "reddit"])
        self.assertTrue(result["partial"])
        self.assertEqual([x["id"] for x in result["results"]], ["ok"])
        self.assertEqual(result["sources"]["x"]["retry_after"], 60)
        self.assertEqual(result["sources"]["reddit"]["status"], "adapter_error")
        self.assertNotIn("synthetic-secret", json.dumps(result))

    def test_provider_partial_status_remains_visible(self):
        result = SearchService({"x": FakeAdapter("x", Page([make_meme("a", "x")], status="partial", detail="Synthetic missing media"))}).search("cat", ["x"])
        self.assertTrue(result["partial"])
        self.assertEqual(result["sources"]["x"]["status"], "partial")
        self.assertEqual(len(result["results"]), 1)

    def test_page_budget_is_bounded_and_reported(self):
        service = SearchService({"x": FakeAdapter("x", Page([make_meme("a", "x")], cursor="more"))}, max_pages=1)
        result = service.search("cat", ["x"])
        self.assertIsNone(result["next_cursor"])
        self.assertTrue(result["sources"]["x"]["pagination_limited"])

    def test_expired_and_unknown_cursors_report_410(self):
        service = SearchService({"x": FakeAdapter("x", Page([make_meme("a", "x"), make_meme("b", "x")]))}, ttl=10)
        with patch("meme_search.service.time.monotonic", return_value=100):
            first = service.search("cat", ["x"], limit=1)
        with patch("meme_search.service.time.monotonic", return_value=111):
            with self.assertRaises(SearchError) as ctx:
                service.search("cat", ["x"], cursor=first["next_cursor"])
        self.assertEqual((ctx.exception.code, ctx.exception.status), ("expired_cursor", 410))
        with self.assertRaises(SearchError) as ctx:
            service.search("cat", ["x"], cursor="unknown-synthetic-cursor")
        self.assertEqual(ctx.exception.status, 410)

    def test_oldest_session_is_evicted_at_capacity(self):
        pages = [Page([make_meme("a", "x"), make_meme("b", "x")]) for _ in range(2)]
        service = SearchService({"x": FakeAdapter("x", *pages)}, max_sessions=1)
        with patch("meme_search.service.time.monotonic", return_value=100):
            first = service.search("cat", ["x"], limit=1)
        with patch("meme_search.service.time.monotonic", return_value=101):
            second = service.search("cat", ["x"], limit=1)
        self.assertNotIn(first["next_cursor"], service.sessions)
        self.assertIn(second["next_cursor"], service.sessions)
        self.assertEqual(len(service.sessions), 1)

    def test_invalid_inputs_get_typed_errors(self):
        service = SearchService({})
        cases = [({"query": None}, "invalid_query"), ({"query": ""}, "invalid_query"),
                 ({"limit": True}, "invalid_limit"), ({"limit": 0}, "invalid_limit"), ({"limit": 51}, "invalid_limit"), ({"limit": "2"}, "invalid_limit"),
                 ({"safe": "true"}, "invalid_safe"), ({"sources": []}, "invalid_sources"), ({"sources": "x"}, "invalid_sources"),
                 ({"sources": ["x", "x"]}, "invalid_sources"), ({"sources": ["unknown"]}, "invalid_sources"),
                 ({"cursor": 123}, "invalid_cursor"), ({"cursor": "a" * 101}, "invalid_cursor")]
        for overrides, code in cases:
            with self.subTest(overrides=overrides), self.assertRaises(SearchError) as ctx:
                service.search(**{"query": "cat", "sources": ["x"], **overrides})
            self.assertEqual(ctx.exception.code, code)

    def test_fixtures_are_marked_demo_copied_and_filtered_by_safety(self):
        fixture = make_meme("demo", "wechat", score=99, origin_kind="demo")
        flagged = make_meme("flagged", "wechat", safety="flagged")
        service = SearchService({"wechat": Disabled("wechat", "Local only", "local_only")}, fixtures=[fixture, flagged])
        result = service.search("猫", ["wechat"])
        self.assertEqual(result["mode"], "demo")
        self.assertEqual([x["id"] for x in result["results"]], ["demo"])
        self.assertEqual(fixture.score, 99)
        self.assertFalse(result["partial"])

    def test_manual_search_links_are_encoded_navigation_aids(self):
        service = SearchService({"x": Disabled("x", "Not configured"), "reddit": Disabled("reddit", "Not configured")})
        result = service.search("猫 & awkward", ["x", "reddit"])
        self.assertEqual(result["results"], [])
        self.assertTrue(result["partial"])
        links = {item["source"]: item for item in result["manual_search_links"]}
        self.assertEqual(parse_qs(urlsplit(links["x"]["url"]).query)["q"], ["猫 & awkward filter:images"])
        self.assertEqual(links["reddit"]["kind"], "manual_search_link")
        self.assertEqual(parse_qs(urlsplit(links["reddit"]["url"]).query)["q"], ["猫 & awkward"])

    def test_local_library_is_included_with_network_disabled(self):
        with tempfile.TemporaryDirectory(prefix="synthetic-service-tests-") as root:
            path = Path(root)
            (path / "cat.png").write_bytes(png_bytes())
            library = Library(path / "library")
            library.ingest(path, [{"file": "cat.png", "title": "cat 猫"}], rights_confirmed=True)
            service = SearchService(create_adapters({}, offline=True), library)
            result = service.search("cat", ["wechat"])
            self.assertEqual(len(result["results"]), 1)
            self.assertEqual(result["mode"], "live_and_local")
            sources = {x["source"]: x for x in service.sources()}
            self.assertEqual(sources["wechat"]["local_items"], 1)
            self.assertEqual(sources["imgflip"]["status"], "offline")


if __name__ == "__main__":
    unittest.main()
