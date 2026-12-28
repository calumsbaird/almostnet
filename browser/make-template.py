"""Turns a saved copy of a real, logged-out GitHub pull request page into template.html.

usage: make-template.py saved-page.html > src/template.html
The saved page must be calumsbaird/almostnet#1 as it stood with one commit.
"""
import re, sys

t = open(sys.argv[1]).read()
TITLE = 'Show fake pull requests in a live side-by-side browser'
HEAD = 'claude/project-thread-6ushcu'
SHA = re.search(r'"headSha":"([0-9a-f]{40})"', t).group(1)
BASE_SHA = re.search(r'"baseSha":"([0-9a-f]{40})"', t).group(1)
CREATED = re.search(r'"createdTime":"([^"]+)"', t).group(1)


def fill(s, kind):
    """kind picks the escaping the worker applies: html or json."""
    s = s.replace('"titleHtml":"%s"' % TITLE, '"titleHtml":"{{title:htmljson}}"')
    s = s.replace(TITLE, '{{title:%s}}' % kind).replace(HEAD, '{{head:%s}}' % kind)
    s = s.replace(SHA, '{{sha}}').replace(SHA[:7], '{{sha7}}').replace(BASE_SHA, '{{baseSha}}').replace(CREATED, '{{created}}')
    s = re.sub(r'(calumsbaird/almostnet/pull/)1\b', r'\g<1>{{number}}', s)
    s = re.sub(r'(calumsbaird%2Falmostnet%2Fpull%2F)1\b', r'\g<1>{{number}}', s)
    s = s.replace('#<!-- -->1<', '#<!-- -->{{number}}<').replace('#1 ', '#{{number}} ').replace('"number":1,', '"number":{{number}},')
    return re.sub(r'\balmostnet\b', '{{repo}}', s)


# The description, the commit line, and the "sign up to comment" box.
t = re.sub(r'(<div class="comment-body[^>]*>).*?(</div>\s*</task-lists>)',
           lambda m: m.group(1) + '{{body}}' + m.group(2), t, count=1, flags=re.S)
t = re.sub(r'(data-dd-action-name="pr.description.copy_markdown" value=")[^"]*"', r'\1"', t)
t = re.sub(r'title="Start the two-browser demo.*?"', 'title="{{title:html}}"', t, flags=re.S)
t = t.replace('>Start the two-browser demo<', '>{{title:html}}<')
t = re.sub(r'<span class="hidden-text-expander inline">.*?</button>\s*</span>', '', t, count=1, flags=re.S)
t = re.sub(r'<div class="Details-content--hidden mt-2">\s*<pre.*?</pre>\s*</div>', '', t, count=1, flags=re.S)
t = re.sub(r'<div id="issue-comment-box">.*?</rails-partial>', '<div id="issue-comment-box">{{comments}}</div></rails-partial>', t, count=1, flags=re.S)
# Social-card metadata repeats the original description.
t = re.sub(r'<meta (?:name|property)="(?:og:image:alt|(?:og:|twitter:)?description)"[^>]*>', '', t)

parts = re.split(r'(<script type="application/json"[^>]*>.*?</script>)', t, flags=re.S)
sys.stdout.write(''.join(fill(p, 'json' if i % 2 else 'html') for i, p in enumerate(parts)))
