import * as React from 'react';

export default function PublicChatPage({ embed }: { embed?: boolean } = {}) {
  return (
    <div>
      {embed ? (
        <>
          <h2>Embedded Chat</h2>
          <p>Embedded chat page</p>
        </>
      ) : (
        <>
          <h2>Public Chat</h2>
          <p>Public chat page</p>
        </>
      )}
    </div>
  );
}