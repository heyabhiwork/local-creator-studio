"""Optional end-to-end checks against a fresh loopback server, without cloud calls."""

import base64
from playwright.sync_api import sync_playwright, expect
from test_studio import studio


def run():
    with studio() as port, sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel="chrome", headless=True)
        try:
            page = browser.new_page()
            page.set_default_timeout(60000)
            expect.set_options(timeout=60000)
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.on(
                "response",
                lambda r: (
                    errors.append((r.status, r.url))
                    if r.status >= 400 and not r.url.endswith("favicon.ico")
                    else None
                ),
            )
            page.goto(f"http://127.0.0.1:{port}/")
            page.click("#voiceoverModeButton")
            expect(page.locator("#voiceoverVoice")).to_have_value("local:0")
            page.fill("#voiceoverText", "A short studio check. " * 150)
            page.click("#generateVoiceover")
            expect(page.locator("#voiceoverPlayer")).not_to_have_js_property(
                "readyState", 0
            )
            expect(page.locator("#downloadVoiceover")).to_have_attribute(
                "download", "A-short-studio-check-A-short.wav"
            )
            print("Voiceover ready")
            for width in (320, 390, 1000, 1440):
                page.set_viewport_size({"width": width, "height": 900})
                page.evaluate(
                    "Promise.all(document.getAnimations().filter(a=>a.transitionProperty).map(a=>a.finished.catch(()=>{})))"
                )
                if page.evaluate("document.documentElement.scrollWidth>innerWidth"):
                    errors.append(
                        page.evaluate(
                            "Array.from(document.querySelectorAll('*')).filter(el=>el.getBoundingClientRect().right>innerWidth+1).slice(0,12).map(el=>[el.tagName,el.id,el.className,el.getBoundingClientRect().right])"
                        )
                    )
            page.click("#textModeButton")
            page.select_option("#duration", "6")
            page.select_option("#resolution", "480")
            page.fill("#voiceScript", "A short studio check.")
            page.click("#generate")
            expect(page.locator("#jobState")).to_have_attribute(
                "data-status", "succeeded"
            )
            expect(page.locator("#resultPlayer")).not_to_have_js_property(
                "readyState", 0
            )
            first = page.locator("#resultPlayer").get_attribute("src")
            print("Narrated video ready")
            page.click("#imageModeButton")
            png = page.evaluate("document.querySelector('#stage').toDataURL()")
            page.set_input_files(
                "#imageFiles",
                {
                    "name": "frame.png",
                    "mimeType": "image/png",
                    "buffer": base64.b64decode(png.split(",")[1]),
                },
            )
            page.click("#generateImageVideo")
            expect(page.locator("#resultPlayer")).not_to_have_attribute("src", first)
            expect(page.locator("#resultPlayer")).not_to_have_js_property(
                "readyState", 0
            )
            page.reload()
            expect(page.locator(".history-download")).to_have_count(2)
            print("Image video and persistent history ready")
            if errors:
                raise AssertionError(errors)
        except Exception:
            if "page" in locals():
                print(
                    errors,
                    page.locator(
                        "#status,#imageRenderStatus,#voiceoverStatus,#jobError"
                    ).all_text_contents(),
                )
            raise
        finally:
            browser.close()


if __name__ == "__main__":
    run()
