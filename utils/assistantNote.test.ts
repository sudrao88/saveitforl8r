import { describe, it, expect } from 'vitest';
import { draftToHtml } from './assistantNote';

describe('draftToHtml', () => {
  it('turns lines, bullets and bold into editor-style HTML', () => {
    const html = draftToHtml('**Tokyo trip**\nThings to book:\n- Flights\n- **Hotel** in Shibuya\n\nSee https://example.com/a?x=1&y=2');
    expect(html).toBe(
      '<div><b>Tokyo trip</b></div><div>Things to book:</div>'
      + '<ul><li>Flights</li><li><b>Hotel</b> in Shibuya</li></ul>'
      + '<div><br></div>'
      + '<div>See <a href="https://example.com/a?x=1&y=2" target="_blank" rel="noopener noreferrer">https://example.com/a?x=1&amp;y=2</a></div>',
    );
  });

  it('escapes markup so a draft can never inject HTML into a note', () => {
    const html = draftToHtml('<img src=x onerror=alert(1)>\n- <script>alert(2)</script> & "quotes"');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('<li>&lt;script&gt;alert(2)&lt;/script&gt; &amp; &quot;quotes&quot;</li>');
  });

  it('collapses runs of blank lines and trims the ends', () => {
    expect(draftToHtml('\n\nOne\r\n\n\n\nTwo\n')).toBe('<div>One</div><div><br></div><div>Two</div>');
  });
});
