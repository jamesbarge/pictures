# Show the full title and cinema in mobile Text view

**PR**: pending
**Date**: 2026-12-16

## Changes
- Below 640 px, the Text view keeps a 48 px time column and stacks the cinema under the film title. Both labels can wrap, and the time stays level with the first title line.
- For listings with a presenter, the browser can break after “PRESENTS” to keep the film name together when it fits.
- The mobile Playwright test checks time alignment, title wrapping and cinema visibility at 360, 390 and 430 px using the long Woman Unknown listing.

## Impact
- In a sample of 12 screenings, the number of fully readable listings rose from 2, 2 and 3 to 12 at each width in Chromium and WebKit.
- A typical row grew from 36.5 to 57 px. The Woman Unknown listing needed an extra 19.5 px for its second title line, with The Garden Cinema visible underneath.
- The Text tables at 640, 1024 and 1440 px matched their previous screenshots in both browsers.
