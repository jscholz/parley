"""Memory files and SKILL.md: read, compare-and-swap write, and what may be written
(parley_route_agent_files). Everything runs on tmp paths; hermes lookups are replaced."""
from __future__ import annotations

import asyncio
import json
import os
import stat

import pytest

from .. import parley_route_agent_files as files
from .. import parley_route_insights as insights

SKILL = "---\nname: gog\ndescription: Google things\n---\n\n# gog\n\nUse the gog CLI.\n"


@pytest.fixture()
def home(tmp_path, monkeypatch):
    memories, skills, bundled = tmp_path / "memories", tmp_path / "skills", tmp_path / "skills" / "bundled-one"
    memories.mkdir()
    (skills / "user-skills" / "gog").mkdir(parents=True)
    (skills / "user-skills" / "gog" / "SKILL.md").write_text(SKILL, encoding="utf-8")
    bundled.mkdir()
    (bundled / "SKILL.md").write_text(SKILL.replace("gog", "bundled-one"), encoding="utf-8")
    external = tmp_path / "elsewhere" / "ext"
    external.mkdir(parents=True)
    (external / "SKILL.md").write_text(SKILL.replace("gog", "ext"), encoding="utf-8")
    rows = [
        {"name": "gog", "description": "Google things", "category": "user-skills", "source": "user",
         "path": skills / "user-skills" / "gog" / "SKILL.md", "root": skills},
        {"name": "bundled-one", "description": "b", "category": "", "source": "bundled", "path": bundled / "SKILL.md", "root": skills},
        {"name": "ext", "description": "e", "category": "", "source": "external", "path": external / "SKILL.md", "root": external.parent},
        {"name": "mystery", "description": "m", "category": "", "source": "unknown", "path": bundled / "SKILL.md", "root": skills},
    ]
    monkeypatch.setattr(files, "memory_dir", lambda: memories)
    monkeypatch.setattr(files, "memory_limits", lambda: {"memory": 2200, "user": 1375})
    monkeypatch.setattr(files, "memory_lock", lambda path: __import__("contextlib").nullcontext())
    monkeypatch.setattr(files, "skill_index", lambda: [files.with_editable(dict(r)) for r in rows])
    monkeypatch.setattr(files, "validate_skill", lambda content, before: None)
    return {"root": tmp_path, "memories": memories, "skills": skills, "rows": rows, "external": external}


def _refusal(fn, *args):
    with pytest.raises(files.FileError) as caught:
        fn(*args)
    return caught.value


# ── memory ───────────────────────────────────────────────────────────────

def test_memory_lists_the_two_files_hermes_keeps_even_before_they_exist(home):
    (home["memories"] / "MEMORY.md").write_text("one\n§\ntwo", encoding="utf-8")
    rows = files.list_memory()
    assert [(r["id"], r["name"], r["exists"], r["editable"]) for r in rows] == [
        ("memory", "MEMORY.md", True, True), ("user", "USER.md", False, True)]
    assert rows[0]["char_count"] == len("one\n§\ntwo") and rows[0]["char_limit"] == 2200
    assert "content" not in rows[0]
    missing = files.read_memory("user")
    assert missing["content"] == "" and missing["hash"] == files.content_hash(None)


def test_memory_write_saves_keeps_a_backup_and_returns_the_new_hash(home):
    path = home["memories"] / "MEMORY.md"
    path.write_text("before", encoding="utf-8")
    os.chmod(path, 0o600)
    opened = files.read_memory("memory")
    saved = files.write_memory("memory", {"content": "after ✓", "base_hash": opened["hash"]})
    assert path.read_text(encoding="utf-8") == "after ✓"
    assert (home["memories"] / "MEMORY.md.bak").read_text(encoding="utf-8") == "before"
    assert saved["backup"] == "MEMORY.md.bak" and saved["content"] == "after ✓"
    assert saved["hash"] == files.content_hash("after ✓".encode()) != opened["hash"]
    assert stat.S_IMODE(path.stat().st_mode) == 0o600, "the file keeps its permissions"
    assert not [p.name for p in home["memories"].iterdir() if p.name.endswith(".tmp")]


def test_only_one_backup_is_kept_and_an_unchanged_save_does_not_touch_it(home):
    path = home["memories"] / "MEMORY.md"
    path.write_text("v1", encoding="utf-8")
    h1 = files.read_memory("memory")["hash"]
    h2 = files.write_memory("memory", {"content": "v2", "base_hash": h1})["hash"]
    same = files.write_memory("memory", {"content": "v2", "base_hash": h2})
    assert same["backup"] is None and (home["memories"] / "MEMORY.md.bak").read_text() == "v1"
    files.write_memory("memory", {"content": "v3", "base_hash": h2})
    assert sorted(p.name for p in home["memories"].iterdir()) == ["MEMORY.md", "MEMORY.md.bak"]
    assert (home["memories"] / "MEMORY.md.bak").read_text() == "v2"


def test_write_is_refused_with_409_when_the_file_changed_since_it_was_read(home):
    path = home["memories"] / "MEMORY.md"
    path.write_text("as opened", encoding="utf-8")
    stale = files.read_memory("memory")["hash"]
    path.write_text("the agent wrote this meanwhile", encoding="utf-8")
    err = _refusal(files.write_memory, "memory", {"content": "mine", "base_hash": stale})
    assert err.status == 409 and err.err_type == "conflict"
    assert err.extra["hash"] == files.content_hash(b"the agent wrote this meanwhile")
    assert path.read_text() == "the agent wrote this meanwhile" and not (home["memories"] / "MEMORY.md.bak").exists()


def test_a_missing_file_is_created_and_a_deleted_one_is_a_conflict(home):
    created = files.write_memory("user", {"content": "hello", "base_hash": files.content_hash(None)})
    path = home["memories"] / "USER.md"
    assert path.read_text() == "hello" and created["backup"] is None
    assert stat.S_IMODE(path.stat().st_mode) == 0o600, "a new memory file is private"
    path.unlink()
    assert _refusal(files.write_memory, "user", {"content": "x", "base_hash": created["hash"]}).status == 409


def test_a_symlinked_file_stays_a_symlink_and_its_target_gets_the_bytes(home):
    real = home["root"] / "repo" / "MEMORY.md"
    real.parent.mkdir()
    real.write_text("in the repo", encoding="utf-8")
    link = home["memories"] / "MEMORY.md"
    link.symlink_to(real)
    files.write_memory("memory", {"content": "edited", "base_hash": files.read_memory("memory")["hash"]})
    assert link.is_symlink() and os.readlink(link) == str(real)
    assert real.read_text() == "edited"
    assert (home["memories"] / "MEMORY.md.bak").read_text() == "in the repo"
    assert not (home["memories"] / "MEMORY.md.bak").is_symlink()


def test_size_cap_and_malformed_bodies(home):
    base = files.content_hash(None)
    assert _refusal(files.write_memory, "memory", {"content": "x" * (files.MAX_BYTES + 1), "base_hash": base}).status == 413
    files.write_memory("memory", {"content": "x" * files.MAX_BYTES, "base_hash": base})
    for body in ({"content": "x"}, {"content": 5, "base_hash": base}, {"base_hash": base}, {"content": "x", "base_hash": ""}, None, []):
        assert _refusal(files.write_memory, "user", body).status == 400
    assert not (home["memories"] / "USER.md").exists()


@pytest.mark.parametrize("file_id", ["../../auth.json", "MEMORY.md", "memory/../user", "", None, "SOUL", "memory\x00"])
def test_memory_ids_are_a_fixed_set_not_paths(home, file_id):
    (home["root"] / "auth.json").write_text("{}", encoding="utf-8")
    assert _refusal(files.read_memory, file_id).status == 404
    assert _refusal(files.write_memory, file_id, {"content": "x", "base_hash": files.content_hash(None)}).status == 404
    assert (home["root"] / "auth.json").read_text() == "{}"
    assert sorted(p.name for p in home["memories"].iterdir()) == []


def test_a_file_that_is_not_text_is_refused_not_mangled(home):
    (home["memories"] / "MEMORY.md").write_bytes(b"\xff\xfe\x00binary")
    assert _refusal(files.read_memory, "memory").status == 415


def test_char_count_matches_how_hermes_budgets_entries():
    assert files.char_count("  a  \n§\n\n§\n b ") == len("a\n§\nb")
    assert files.char_count("") == 0


# ── skills ───────────────────────────────────────────────────────────────

def test_skill_read_says_which_skills_may_be_edited(home):
    mine = files.read_skill("gog")
    assert mine["content"] == SKILL and mine["editable"] is True and mine["source"] == "user" and mine["read_only_reason"] is None
    assert mine["hash"] == files.content_hash(SKILL.encode())
    for name, source in (("bundled-one", "bundled"), ("ext", "external"), ("mystery", "unknown")):
        view = files.read_skill(name)
        assert view["editable"] is False and view["source"] == source and view["read_only_reason"]


def test_only_the_users_own_skill_can_be_written(home):
    saved = files.write_skill("gog", {"content": SKILL + "more\n", "base_hash": files.read_skill("gog")["hash"]})
    path = home["skills"] / "user-skills" / "gog" / "SKILL.md"
    assert path.read_text() == SKILL + "more\n" and saved["backup"] == "SKILL.md.bak"
    assert (path.parent / "SKILL.md.bak").read_text() == SKILL
    for name in ("bundled-one", "ext", "mystery"):
        before = files.read_skill(name)
        err = _refusal(files.write_skill, name, {"content": SKILL, "base_hash": before["hash"]})
        assert err.status == 403 and err.err_type == "read_only"
        assert files.read_skill(name)["hash"] == before["hash"]
    assert not (home["external"] / "SKILL.md.bak").exists()


def test_skill_write_conflict_and_validation(home, monkeypatch):
    stale = files.read_skill("gog")["hash"]
    path = home["skills"] / "user-skills" / "gog" / "SKILL.md"
    path.write_text(SKILL + "agent edit\n", encoding="utf-8")
    assert _refusal(files.write_skill, "gog", {"content": SKILL, "base_hash": stale}).status == 409
    monkeypatch.setattr(files, "validate_skill", lambda content, before: "Frontmatter must include 'name' field.")
    err = _refusal(files.write_skill, "gog", {"content": "no frontmatter", "base_hash": files.read_skill("gog")["hash"]})
    assert err.status == 422 and "name" in err.message
    assert path.read_text() == SKILL + "agent edit\n"


@pytest.mark.parametrize("name", ["../../../etc/passwd", "user-skills/gog/../../bundled-one", "/etc/passwd", "gog/SKILL.md",
                                   "user-skills/gog", "GOG", "gog ", "", None, 7, "x" * 600])
def test_skill_names_select_a_catalog_row_and_are_never_a_path(home, name):
    assert _refusal(files.read_skill, name).status in (400, 404)
    assert _refusal(files.write_skill, name, {"content": SKILL, "base_hash": files.content_hash(SKILL.encode())}).status in (400, 404)


def test_a_user_skill_whose_file_links_outside_the_skills_folder_is_read_only(home):
    outside = home["root"] / "outside.md"
    outside.write_text(SKILL, encoding="utf-8")
    path = home["skills"] / "user-skills" / "gog" / "SKILL.md"
    path.unlink()
    path.symlink_to(outside)
    view = files.read_skill("gog")
    assert view["editable"] is False and "outside" in view["read_only_reason"]
    assert _refusal(files.write_skill, "gog", {"content": SKILL + "x", "base_hash": view["hash"]}).status == 403
    assert outside.read_text() == SKILL


def test_a_skill_linked_inside_the_skills_folder_is_written_through_the_link(home):
    path = home["skills"] / "user-skills" / "gog" / "SKILL.md"
    real = home["skills"] / "user-skills" / "gog" / "REAL.md"
    path.rename(real)
    path.symlink_to(real)
    files.write_skill("gog", {"content": SKILL + "x\n", "base_hash": files.read_skill("gog")["hash"]})
    assert path.is_symlink() and real.read_text() == SKILL + "x\n"


def test_renaming_a_skill_through_its_frontmatter_is_refused(monkeypatch):
    import sys, types
    utils = types.ModuleType("agent.skill_utils")
    utils.parse_frontmatter = lambda text: ({"name": text.split("name: ")[1].split("\n")[0]} if "name: " in text else {}, "")
    manager = types.ModuleType("tools.skill_manager_tool")
    manager._validate_frontmatter = lambda content: None if content.startswith("---") else "SKILL.md must start with YAML frontmatter (---)."
    monkeypatch.setitem(sys.modules, "agent.skill_utils", utils)
    monkeypatch.setitem(sys.modules, "tools.skill_manager_tool", manager)
    assert files.validate_skill(SKILL + "more", SKILL) is None
    assert "must stay 'gog'" in files.validate_skill(SKILL.replace("name: gog", "name: other"), SKILL)
    assert "frontmatter" in files.validate_skill("plain text", SKILL)


def test_skills_list_carries_source_and_editable(home):
    rows = insights.read_skills(catalog=files.skill_index(), disabled={"ext"})
    assert {r["name"]: (r["source"], r["editable"], r["enabled"]) for r in rows} == {
        "gog": ("user", True, True), "bundled-one": ("bundled", False, True),
        "ext": ("external", False, False), "mystery": ("unknown", False, True)}


# ── handlers ─────────────────────────────────────────────────────────────

class _Ctx:
    def __init__(self, ok=True):
        self.check_http_auth = lambda request: ok


class _Request:
    def __init__(self, *, file_id=None, name=None, body=None):
        self.match_info = {"file_id": file_id} if file_id is not None else {}
        self.query = {"name": name} if name is not None else {}
        self._body = body

    async def json(self):
        if isinstance(self._body, Exception):
            raise self._body
        return self._body


def _run(coro):
    return asyncio.new_event_loop().run_until_complete(coro)


def test_handlers_map_refusals_to_status_codes(home):
    (home["memories"] / "MEMORY.md").write_text("m", encoding="utf-8")
    assert _run(files.handle_memory_list(_Ctx(ok=False), _Request())).status == 401
    assert _run(files.handle_skill_write(_Ctx(ok=False), _Request(name="gog", body={}))).status == 401
    listed = _run(files.handle_memory_list(_Ctx(), _Request()))
    assert listed.status == 200 and [r["id"] for r in json.loads(listed.text)["data"]] == ["memory", "user"]
    opened = json.loads(_run(files.handle_memory_read(_Ctx(), _Request(file_id="memory"))).text)
    ok = _run(files.handle_memory_write(_Ctx(), _Request(file_id="memory", body={"content": "n", "base_hash": opened["hash"]})))
    assert ok.status == 200 and json.loads(ok.text)["content"] == "n"
    stale = _run(files.handle_memory_write(_Ctx(), _Request(file_id="memory", body={"content": "z", "base_hash": opened["hash"]})))
    body = json.loads(stale.text)
    assert stale.status == 409 and body["error"]["type"] == "conflict" and body["hash"] == files.content_hash(b"n")
    assert _run(files.handle_memory_write(_Ctx(), _Request(file_id="memory", body=ValueError("bad json")))).status == 400
    assert _run(files.handle_memory_read(_Ctx(), _Request(file_id="../x"))).status == 404
    assert _run(files.handle_skill_read(_Ctx(), _Request(name="gog"))).status == 200
    assert _run(files.handle_skill_read(_Ctx(), _Request())).status == 400
    assert _run(files.handle_skill_write(_Ctx(), _Request(name="bundled-one", body={"content": SKILL, "base_hash": "x"}))).status == 403
