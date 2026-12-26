// Compile only into an explicit live test build and use a private test home.
use super::*;
pub fn step(desk: &mut Desk, window: &mut Window, cx: &mut Context<Desk>) {
    let Ok(mode) = std::env::var("DOOLITTLE_GPUI_TEST") else {
        return;
    };
    assert!(
        std::env::var("HOME")
            .unwrap()
            .starts_with("/tmp/dool-gpui.")
    );
    if desk.busy {
        return;
    }
    let reports = [
        (1, "The bakery sells rye bread.", "rye"),
        (1, "The car mechanic works at Juniper Garage.", "Juniper"),
        (2, "The library opens every Tuesday.", "Tuesday"),
        (2, "The veterinary clinic for pets is Saffron.", "Saffron"),
    ];
    let turn = desk.messages.len() / 2;
    if let Some((_, reply)) = desk.messages.last() {
        if mode == "recall" {
            assert!(reply.contains("Juniper") && reply.contains("Saffron"));
        } else {
            assert!(reply.contains(reports[turn - 1].2) && reply.contains("memory · saved"));
        }
        eprintln!("Verified turn {turn}");
    }
    if turn == reports.len() || (mode == "recall" && turn == 1) {
        eprintln!("Journey complete");
        return;
    }
    let (agent, text) = if mode == "recall" {
        (0,"Where should I take my automobile for repairs and which animal hospital treats my dog?".to_string())
    } else {
        assert_eq!(mode, "send");
        let (agent, fact, _) = reports[turn];
        (
            agent,
            format!(
                "This is a simple chat. Do not use any tools or files. Repeat exactly. Answer in one sentence using this fact: {fact}"
            ),
        )
    };
    desk.agent = agent;
    let handle = cx.entity();
    window.on_next_frame(move |window, cx| {
        handle.update(cx, |desk, cx| {
            if desk.busy {
                return;
            }
            if desk.pending.is_none() {
                desk.editor
                    .update(cx, |i, cx| i.set_value(text.clone(), window, cx));
            }
            desk.submit(window, cx);
        })
    });
}
