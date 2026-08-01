import { useState } from 'react';
import HomeView from './components/Home.jsx';
import RoomView from './components/Room.jsx';

export default function App() {
  const [session, setSession] = useState(null);

  return session ? (
    <RoomView key={session.roomId} session={session} onLeave={() => setSession(null)} />
  ) : (
    <HomeView onJoined={setSession} />
  );
}
