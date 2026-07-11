# Injection Fixture

This synthetic (labeled) fixture contains hostile raw HTML that MUST come out
escaped — markdown-it runs with `html: false`.

A raw script tag: <script>alert(1)</script>

An image with an onerror handler: <img src=x onerror="alert(2)">

An inline event handler in an anchor: <a href="#" onclick="alert(3)">click</a>

Some `<code>&lt;script&gt;</code>` in a code span for good measure.
