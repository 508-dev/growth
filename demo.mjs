import { once } from 'node:events';
import { createApp } from './server.mjs';

// Drive the real HTTP workflow with an earlier clock so the desk starts with a due reminder.
export async function seedDemo({ dbPath, databaseUrl, config, token, now = new Date() }) {
  const hour = 3_600_000;
  const time = offset => new Date(now.getTime() + offset * hour);
  const app = await createApp({ dbPath, databaseUrl, config, clock: () => time(-2) });
  try {
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    const post = async (path, body) => {
      const response = await fetch(`http://127.0.0.1:${app.server.address().port}/api/v1/${path}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error('Demo setup failed at ' + path);
      return response.json();
    };
    const idea = async (brandId, title, body, event) =>
      (await post('ideas', { brandId, title, body, ...event })).idea.id;

    async function variant(ideaId, channel, text, stage = 'draft') {
      let { draft } = await post('drafts', { ideaId, channel, text });
      if (stage === 'draft') return;
      for (const action of ['submit', 'approve', 'schedule']) {
        const data = { version: draft.version };
        if (action === 'schedule') data.scheduledAt = time(stage).toISOString();
        ({ draft } = await post('drafts/' + draft.id + '/' + action, data));
        if (draft.status === stage) return;
      }
    }

    const field = await idea('fern', 'Inside the print studio', 'A short photo essay on mixing botanical inks.');
    await variant(field, 'instagram', 'Three shades of green, pressed from one leaf. A look inside our studio this morning.', 72);
    await variant(field, 'linkedin', 'Our print team turned a tray of offcuts into a new collection of field notebooks.', 'approved');
    const walking = await idea('tide', 'A slow weekend in Port Vale', 'Reader guide to the old pier and cliff path.');
    await variant(walking, 'email', 'Subject: Two days on foot in Port Vale\n\nStart at the pier at low tide. Follow the blue trail to the lighthouse.', 48);
    await variant(walking, 'facebook_group', 'Which stretch of the Port Vale coast would you walk again?');
    const workshop = await idea('fern', 'Bookbinding open house', 'Invite the neighbourhood to our first drop-in workshop.');
    await variant(workshop, 'facebook_page', 'Drop by the bindery this weekend. Bring an old map and leave with a hand-stitched notebook.', 24);
    const fare = await idea('tide', 'Fare alert · Harbor to Northbay', 'Round trip from $84. Verify seats before sharing.', {
      source: 'fare-feed', externalId: 'bay-saver-01', expiresAt: time(15).toISOString(),
    });
    await variant(fare, 'reddit', 'r/CoastalTrips · Northbay ferry fares\nThe midweek sailing is down to $84 return. Check the fare conditions before booking.', 'review');
    await variant(fare, 'threads', 'Northbay for $84 round trip. Check the midweek ferry while the low fares last.', -1);
  } finally {
    await new Promise(resolve => app.server.close(resolve));
    await app.close();
  }
}
