"""The rule that matters most here: nothing marked private is ever visible without a login."""
import pytest


def entry(client, h, who="manager", **overrides):
    body = {"title": "Storing basmati rice", "body": "Keep it **dry**.", "category": "Storage", **overrides}
    r = client.post("/cookbook", headers=h[who], json=body)
    assert r.status_code == 201, r.text
    return r.json()


# ---------------------------------------------------------------- visibility
def test_entries_are_private_by_default(client, h):
    e = entry(client, h)
    assert e["visibility"] == "private"
    assert client.get("/public/cookbook").json() == []
    assert client.get(f"/public/cookbook/{e['slug']}").status_code == 404


def test_public_entry_readable_without_login(client, h):
    e = entry(client, h, visibility="public", tags=["Rice", "storage", "rice"])
    assert e["tags"] == ["rice", "storage"]  # lower-cased and de-duplicated

    listing = client.get("/public/cookbook")
    assert listing.status_code == 200
    assert [x["slug"] for x in listing.json()] == [e["slug"]]
    assert "body" not in listing.json()[0]  # lists stay small

    one = client.get(f"/public/cookbook/{e['slug']}")
    assert one.status_code == 200
    assert one.json()["body"] == "Keep it **dry**."
    assert "max-age" in one.headers["cache-control"]


def test_public_responses_do_not_leak_internal_fields(client, h):
    e = entry(client, h, visibility="public")
    for payload in (client.get("/public/cookbook").json()[0], client.get(f"/public/cookbook/{e['slug']}").json()):
        assert set(payload) <= {"slug", "title", "summary", "category", "tags", "updated_at", "body"}
        assert "author_id" not in payload and "visibility" not in payload and "id" not in payload


def test_private_entry_is_invisible_publicly_by_every_route(client, h):
    secret = entry(client, h, title="Supplier price list", body="Internal only", category="Pricing",
                   tags=["pricing"], summary="internal summary")
    pub = entry(client, h, title="Public guide", visibility="public", category="Guides")

    # Not by slug, not in the list, not by search, category or tag filters, not in categories.
    assert client.get(f"/public/cookbook/{secret['slug']}").status_code == 404
    assert client.get("/public/cookbook", params={"q": "Internal"}).json() == []
    assert client.get("/public/cookbook", params={"category": "Pricing"}).json() == []
    assert client.get("/public/cookbook", params={"tag": "pricing"}).json() == []
    assert client.get("/public/cookbook/categories").json() == ["Guides"]
    assert [x["slug"] for x in client.get("/public/cookbook").json()] == [pub["slug"]]
    # Asking for private entries explicitly changes nothing.
    assert client.get("/public/cookbook", params={"visibility": "private"}).json() == [
        {k: v for k, v in x.items()} for x in client.get("/public/cookbook").json()]
    # By id, the public route does not exist for private entries either.
    assert client.get(f"/public/cookbook/{secret['id']}").status_code == 404


def test_unpublishing_hides_the_entry_at_once(client, h):
    e = entry(client, h, visibility="public")
    assert client.get(f"/public/cookbook/{e['slug']}").status_code == 200
    r = client.patch(f"/cookbook/{e['id']}", headers=h["manager"], json={"visibility": "private"})
    assert r.status_code == 200
    assert client.get(f"/public/cookbook/{e['slug']}").status_code == 404
    assert client.get("/public/cookbook").json() == []


def test_publishing_a_private_entry(client, h):
    e = entry(client, h)
    client.patch(f"/cookbook/{e['id']}", headers=h["manager"], json={"visibility": "public"})
    assert client.get(f"/public/cookbook/{e['slug']}").status_code == 200


# ---------------------------------------------------------------- internal access
def test_internal_routes_need_login(client, h):
    e = entry(client, h)
    assert client.get("/cookbook").status_code == 401
    assert client.get(f"/cookbook/{e['id']}").status_code == 401
    assert client.post("/cookbook", json={"title": "t", "body": "b", "category": "c"}).status_code == 401
    assert client.patch(f"/cookbook/{e['id']}", json={"title": "t"}).status_code == 401
    assert client.delete(f"/cookbook/{e['id']}").status_code == 401


def test_staff_read_everything_but_cannot_write(client, h):
    private = entry(client, h)
    entry(client, h, title="Open guide", visibility="public")
    rows = client.get("/cookbook", headers=h["staff"]).json()
    assert {r["visibility"] for r in rows} == {"public", "private"}
    assert client.get(f"/cookbook/{private['id']}", headers=h["staff"]).json()["body"]

    assert client.post("/cookbook", headers=h["staff"],
                       json={"title": "t", "body": "b", "category": "c"}).status_code == 403
    assert client.patch(f"/cookbook/{private['id']}", headers=h["staff"], json={"title": "x"}).status_code == 403
    assert client.delete(f"/cookbook/{private['id']}", headers=h["staff"]).status_code == 403


def test_internal_list_can_filter_by_visibility(client, h):
    entry(client, h, title="A", visibility="public")
    entry(client, h, title="B")
    only_private = client.get("/cookbook", headers=h["staff"], params={"visibility": "private"}).json()
    assert [r["title"] for r in only_private] == ["B"]


# ---------------------------------------------------------------- slugs, edits, deletes
def test_slugs_are_unique_and_stable(client, h):
    a = entry(client, h, title="Handling Wool!", visibility="public")
    b = entry(client, h, title="Handling wool", visibility="public")
    assert a["slug"] == "handling-wool"
    assert b["slug"] == "handling-wool-2"
    client.patch(f"/cookbook/{a['id']}", headers=h["manager"], json={"title": "Completely different"})
    assert client.get("/public/cookbook/handling-wool").status_code == 200  # shared links keep working


def test_slug_cannot_collide_with_categories_route(client, h):
    e = entry(client, h, title="Categories", visibility="public")
    assert e["slug"] != "categories"
    assert client.get(f"/public/cookbook/{e['slug']}").json()["title"] == "Categories"
    assert client.get("/public/cookbook/categories").json() == ["Storage"]


def test_edit_changes_tags_and_bumps_updated_at(client, h):
    e = entry(client, h, tags=["a", "b"])
    r = client.patch(f"/cookbook/{e['id']}", headers=h["manager"], json={"tags": ["b", "c"], "summary": "New"})
    assert r.json()["tags"] == ["b", "c"] and r.json()["summary"] == "New"
    assert r.json()["updated_at"] >= e["updated_at"]
    assert client.patch(f"/cookbook/{e['id']}", headers=h["manager"], json={"tags": []}).json()["tags"] == []


def test_delete_removes_entry_and_its_tags(client, h):
    e = entry(client, h, visibility="public", tags=["x"])
    assert client.delete(f"/cookbook/{e['id']}", headers=h["manager"]).status_code == 204
    assert client.get(f"/public/cookbook/{e['slug']}").status_code == 404
    assert client.get(f"/cookbook/{e['id']}", headers=h["manager"]).status_code == 404


def test_search_treats_wildcards_literally(client, h):
    entry(client, h, title="Moisture 13% max", visibility="public")
    entry(client, h, title="Anything else", visibility="public")
    assert len(client.get("/public/cookbook", params={"q": "13%"}).json()) == 1
    assert client.get("/public/cookbook", params={"q": "%"}).json()[0]["title"] == "Moisture 13% max"
    assert len(client.get("/public/cookbook", params={"q": "%"}).json()) == 1
    assert client.get("/public/cookbook", params={"q": "_"}).json() == []


@pytest.mark.parametrize("bad", [
    {"title": ""}, {"body": ""}, {"category": ""}, {"tags": ["bad tag!"]},
    {"tags": [f"t{i}" for i in range(11)]}, {"visibility": "everyone"}, {"unknown": 1},
    {"body": "x" * 50_001},
])
def test_invalid_entries_rejected(client, h, bad):
    body = {"title": "T", "body": "B", "category": "C", **bad}
    assert client.post("/cookbook", headers=h["manager"], json=body).status_code == 422


def test_body_is_returned_verbatim_not_rendered(client, h):
    """The API stores text. Rendering and sanitising Markdown is the website's job."""
    e = entry(client, h, body="<script>alert(1)</script> **x**", visibility="public")
    assert client.get(f"/public/cookbook/{e['slug']}").json()["body"] == "<script>alert(1)</script> **x**"


def test_public_pagination_limits(client, h):
    for i in range(3):
        entry(client, h, title=f"Entry {i}", visibility="public")
    assert len(client.get("/public/cookbook", params={"limit": 2}).json()) == 2
    assert len(client.get("/public/cookbook", params={"limit": 2, "offset": 2}).json()) == 1
    assert client.get("/public/cookbook", params={"limit": 1000}).status_code == 422
