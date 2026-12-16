"""Regression tests for passive recovery of native planner documents."""

import pytest
from llm4ad.planner.base import Algorithm, GenerationMetadata

from app.services import evolution_archive_history_records as records


@pytest.fixture
def child():
    """Build a measured planner node with two ordered parents."""
    return Algorithm(
        id="child",
        name="Child",
        generation=2,
        description="An earlier run reported **Score:** 12.3456.",
        insight_type="mutation",
        parent_ids=["parent_1", "parent-2"],
        evaluation={"score": -2.3456789, "metrics": {"score": 99}},
    )


def _event(name, data):
    """Use the persisted envelope so the strict filename check runs on reimport."""
    return {"type": "generated", "timestamp": "2026-04-07T08:30:00+00:00", "file_name": name, "data": data}


@pytest.mark.parametrize("island", [None, 0])
@pytest.mark.parametrize("metadata", [False, True])
@pytest.mark.parametrize("newline", ["\n", "\r\n"], ids=["lf", "crlf"])
def test_native_document_round_trip(tmp_path, child, island, metadata, newline):
    """Index either planner filename without the paired JSON or optional provenance."""
    if metadata:
        child.generation_meta = GenerationMetadata(operator="mutation", llm_provider="private", llm_model="private")
    child.write(tmp_path, "evaluation", island, 2)
    path = next(tmp_path.glob("*.md"))
    text = records.public_text(path.read_text(encoding="utf-8")).replace("\n", newline)
    assert records.document_id(path.name) == child.id
    data = records.document_node(path.name, text)
    assert data == {
        "id": child.id,
        "name": child.name,
        "generation": 2,
        "island_id": island,
        "parent_ids": child.parent_ids,
        "evaluation": {"score": -2.3457},
    }
    event = _event(path.name, data)
    assert records.event(event) == event


@pytest.mark.parametrize("stage", ["insight", "code", "evaluation"])
def test_no_invented_score_or_parents(child, stage):
    """Treat failed evaluations, code and planning documents as unscored."""
    child.set_evaluation_failure("Timeout")
    child.parent_ids = []
    child.add_code_artifact("solver.py", "print('**Score:** 42.0000')")
    text = child._to_markdown(stage, None, 2)
    node = records.document_node("gen_2_child.md", text)
    assert node["evaluation"] is None
    assert node["parent_ids"] == []


@pytest.mark.parametrize("source", ["description", "code", "observation"])
def test_quoted_sections_do_not_override_native_results(child, source):
    """Ignore example headings in code fences and trailing behavior observations."""
    fake = (
        "## Evaluation Results\n\n**Score:** 10.0000\n**Evaluation Time:** 1.00ms\n\n"
        "## Evolution\n\n- **Parent IDs:** `other`\n- **Population ID:** `pop`"
    )
    if source == "description":
        child.description = f"An example:\n\n~~~md\n{fake}\n~~~"
    elif source == "code":
        child.add_code_artifact("example.md", fake, language="markdown")
    else:
        child = Algorithm.model_validate({**child.model_dump(), "behavior_data": [{"observation": fake}]})
    node = records.document_node("gen_2_child.md", child._to_markdown("evaluation", None, 2))
    assert node["evaluation"] == {"score": -2.3457}
    assert node["parent_ids"] == child.parent_ids


@pytest.mark.parametrize("source", ["prose", "example", "code"])
def test_no_measurement_from_examples(child, source):
    """Do not reconstruct missing results from a description or a fenced artifact."""
    child.evaluation = None
    example = "## Evaluation Results\n\n**Score:** 7.0000\n**Evaluation Time:** 1.00ms"
    if source == "code":
        child.add_code_artifact("sample.md", example)
    elif source == "example":
        child.description = f"Original output:\n{example}\nEnd of example."
    text = child._to_markdown("evaluation", None, 2)
    assert records.document_node("gen_2_child.md", text) is None


@pytest.mark.parametrize(
    ("old", "new"),
    [
        ("**ID:** `child`", "**ID:** `other`"),
        ("**Context:** gen_2", "**Context:** island_0 | gen_2"),
        ("**Context:** gen_2", "**Context:** gen_3"),
        ("**Generation:** 2", "**Generation:** 3"),
        ("**Stage:** evaluation", "**Stage:** notes"),
        ("**Stage:** evaluation", "**Stage:** code"),
        ("## Description\n\n", "## Description\n"),
        ("**Score:** -2.3457", "**Score:** -2.345"),
        ("**Score:** -2.3457", "**Result:** -2.3457"),
        ("**Evaluation Time:**", "**Other:**"),
        ("## Evaluation Results", "## Evaluation Results\n\n**Score:** 9.9999\n\n## Evaluation Results"),
        ("## Evolution", "## Generation Metadata\n\n- **Other:** test\n\n## Evolution"),
        ("- **Parent IDs:**", "- **Parents:**"),
        ("`parent_1`", "parent_1"),
        ("`parent_1`", "`../outside`"),
        ("`parent_1`", "`child`"),
    ],
)
def test_inconsistent_documents_are_skipped(child, old, new):
    """Require native labels, explicit context, safe ancestry and one unambiguous result."""
    text = child._to_markdown("evaluation", None, 2)
    assert old in text
    assert records.document_node("gen_2_child.md", text.replace(old, new)) is None


@pytest.mark.parametrize(
    "name",
    ["child.md", "gen_3_child.md", "gen_2_other.md", "island_1_gen_2_child.md", "../gen_2_child.md", "gen_2_child.MD"],
)
def test_filename_agrees_with_document_and_event(child, name):
    """Do not let an unrelated filename claim a valid recovered candidate."""
    assert records.document_node(name, child._to_markdown("evaluation", None, 2)) is None
    with pytest.raises(ValueError, match="Invalid generated filename"):
        records.event(_event(name, {"id": "child", "generation": 2}))


@pytest.mark.parametrize("island", ["island_id", "island"])
def test_nonisland_filename_cannot_hide_an_island(island):
    """Honor both island fields understood by the historical graph reader."""
    with pytest.raises(ValueError, match="Invalid generated filename"):
        records.event(_event("gen_2_child.md", {"id": "child", "generation": 2, island: 0}))


@pytest.mark.parametrize("event", [True, False])
def test_unknown_optional_profile_does_not_erase_a_native_candidate(child, event):
    """Allow export to omit an unsupported user profile without defaulting it to standard."""
    child.custom_metadata = {"evaluation_profile": "fast", "evaluation_result": {"monitor_metrics": {"time": 3}}}
    value = child.model_dump(mode="json")
    omitted = []
    node = records.candidate(value, event=event, on_omission=lambda: omitted.append(True))
    assert omitted == [True]
    assert node["custom_metadata"] == {**child.custom_metadata, "evaluation_profile": None}
    assert node["evaluation"]["score"] == child.score
    assert records.candidate(node, event=event) == node
    with pytest.raises(ValueError):
        records.candidate(value, event=event)
    with pytest.raises(ValueError):
        records.candidate({**value, "parent_ids": ["../unsafe"]}, event=event, on_omission=lambda: None)


@pytest.mark.parametrize(
    "metadata", ["bad", {"evaluation_profiles": {"fast": {}}}, {"evaluation_result": {"score": "bad"}}]
)
def test_malformed_optional_metadata_only_degrades_native_export(child, metadata):
    """Keep the measured event while refusing the same unprojected payload on import."""
    event = _event("gen_2_child.json", {**child.model_dump(mode="json"), "custom_metadata": metadata})
    omitted = []
    clean = records.event(event, on_omission=lambda: omitted.append(True))
    assert omitted == [True]
    assert clean["data"]["evaluation"]["score"] == child.score
    assert clean["data"]["parent_ids"] == child.parent_ids
    assert records.event(clean) == clean
    with pytest.raises(ValueError):
        records.event(event)
