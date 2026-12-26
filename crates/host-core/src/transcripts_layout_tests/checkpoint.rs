fn checkpoint(id: &str, through: &str) -> CompactionRecord {
    CompactionRecord {
        id: id.into(),
        summary: format!("summary {id}"),
        first_kept_message_id: None,
        through_message_id: through.into(),
        through_coord: None,
        through_position: None,
        logical_through_message_id: None,
        logical_through_coord: None,
        logical_through_position: None,
        tokens_before: 42_000,
        usage: Some(json!({ "input": 100, "output": 20 })),
        retained_tail: None,
        details: None,
        provider_id: None,
        model_id: None,
        source: None,
        created_at: CREATED_AT.into(),
    }
}

/// A rebuild files its checkpoint once the turn's last record is written, so the
/// newest checkpoint has no message after it. The tail window is what a session
/// open reads, and the newest element of the chain is the active model context,
/// the rebuilt markers' usage, and the undo invalidation source.
#[test]
fn tail_window_carries_the_checkpoint_filed_after_the_last_message() {
    let _layout_test_guard = layout_test_guard();
    let dir = tempdir().unwrap();
    for id in ["m1", "m2"] {
        append_message(
            dir.path(),
            "layout-regression",
            CREATED_AT,
            &message(id, id),
        )
        .unwrap();
    }
    append_compaction(
        dir.path(),
        "layout-regression",
        CREATED_AT,
        &checkpoint("compact-tail", "m2"),
    )
    .unwrap();

    let layout =
        refresh_layout(dir.path(), "layout-regression", TranscriptLayout::default()).unwrap();
    assert_eq!(layout.message_count(), 2);
    let read =
        read_transcript_window_with_layout(dir.path(), "layout-regression", &layout, 1, Some(1))
            .unwrap();
    assert_eq!(read.messages.len(), 1);
    assert_eq!(read.messages[0].id, "m2");
    assert_eq!(
        read.compactions
            .iter()
            .map(|record| record.id.as_str())
            .collect::<Vec<_>>(),
        ["compact-tail"],
        "the checkpoint filed after the last message is the active view"
    );

    // The unwindowed read is the model-context path and agrees.
    let whole =
        read_transcript_window_with_layout(dir.path(), "layout-regression", &layout, 0, None)
            .unwrap();
    assert_eq!(whole.compactions.len(), 1);
}

/// An older window keeps the partition it had: a checkpoint after its last row
/// belongs to the next window, where it is the divider in force. The tail window
/// carries both that divider and the one filed after it.
#[test]
fn older_window_does_not_carry_the_checkpoint_filed_after_the_tail() {
    let _layout_test_guard = layout_test_guard();
    let dir = tempdir().unwrap();
    for id in ["m1", "m2"] {
        append_message(
            dir.path(),
            "layout-regression",
            CREATED_AT,
            &message(id, id),
        )
        .unwrap();
    }
    append_compaction(
        dir.path(),
        "layout-regression",
        CREATED_AT,
        &checkpoint("mid", "m2"),
    )
    .unwrap();
    append_message(
        dir.path(),
        "layout-regression",
        CREATED_AT,
        &message("m3", "m3"),
    )
    .unwrap();
    append_compaction(
        dir.path(),
        "layout-regression",
        CREATED_AT,
        &checkpoint("compact-tail", "m3"),
    )
    .unwrap();

    let layout =
        refresh_layout(dir.path(), "layout-regression", TranscriptLayout::default()).unwrap();
    let older =
        read_transcript_window_with_layout(dir.path(), "layout-regression", &layout, 0, Some(2))
            .unwrap();
    assert_eq!(
        older
            .messages
            .iter()
            .map(|record| record.id.as_str())
            .collect::<Vec<_>>(),
        ["m1", "m2"]
    );
    assert!(
        older.compactions.is_empty(),
        "a checkpoint after this window's last row belongs to the next window: {:?}",
        older
            .compactions
            .iter()
            .map(|record| record.id.as_str())
            .collect::<Vec<_>>()
    );

    let tail =
        read_transcript_window_with_layout(dir.path(), "layout-regression", &layout, 2, Some(2))
            .unwrap();
    assert_eq!(
        tail.messages
            .iter()
            .map(|record| record.id.as_str())
            .collect::<Vec<_>>(),
        ["m3"]
    );
    assert_eq!(
        tail.compactions
            .iter()
            .map(|record| record.id.as_str())
            .collect::<Vec<_>>(),
        ["mid", "compact-tail"]
    );
}
