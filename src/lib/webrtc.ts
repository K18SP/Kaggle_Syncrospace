'use client';

import { db } from '@/lib/firebase';
import { collection, doc, onSnapshot, setDoc, addDoc, updateDoc, getDoc, deleteDoc, query, where, getDocs } from 'firebase/firestore';

const STUN_SERVERS: RTCIceServer[] = [
  { urls: [
    'stun:stun.l.google.com:19302',
    'stun:stun1.l.google.com:19302',
    'stun:stun2.l.google.com:19302',
    'stun:stun3.l.google.com:19302',
    'stun:stun4.l.google.com:19302',
  ]}
];

// TURN servers for better connectivity (you may want to configure your own)
const TURN_SERVERS: RTCIceServer[] = [
  // Add your TURN servers here if needed
  // { urls: 'turn:your-turn-server.com:3478', username: 'user', credential: 'pass' }
];

const ICE_SERVERS = [...STUN_SERVERS, ...TURN_SERVERS];

export type RoomHandles = {
  peerConnection: RTCPeerConnection;
  localStream: MediaStream;
  remoteStream: MediaStream;
  unsubscribeCandidates?: () => void;
  roomRef?: ReturnType<typeof doc>;
  callerCandidatesRef?: ReturnType<typeof collection>;
  calleeCandidatesRef?: ReturnType<typeof collection>;
};

export type MultiPeerConnection = {
  peerId: string;
  peerConnection: RTCPeerConnection;
  remoteStream: MediaStream;
  isConnected: boolean;
  unsubscribeCandidates?: () => void;
};

export type PeerManager = {
  stop: () => void;
  getConnections: () => MultiPeerConnection[];
};

export async function startLocalMedia(constraints: MediaStreamConstraints = { video: true, audio: true }) {
  const stream = await navigator.mediaDevices.getUserMedia(constraints);
  return stream;
}

export async function createRoom(spaceId: string, roomId: string, localStream: MediaStream): Promise<RoomHandles> {
  const peerConnection = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  const remoteStream = new MediaStream();
  const roomRef = doc(db, `spaces/${spaceId}/rooms/${roomId}`);
  const callerCandidatesRef = collection(roomRef, 'callerCandidates');
  const calleeCandidatesRef = collection(roomRef, 'calleeCandidates');

  // Add error handling
  peerConnection.onconnectionstatechange = () => {
    console.log('Connection state:', peerConnection.connectionState);
  };

  peerConnection.oniceconnectionstatechange = () => {
    console.log('ICE connection state:', peerConnection.iceConnectionState);
  };

  localStream.getTracks().forEach(track => peerConnection.addTrack(track, localStream));
  peerConnection.ontrack = event => {
    console.log('Received remote track:', event.track.kind);
    event.streams[0].getTracks().forEach(track => remoteStream.addTrack(track));
  };

  peerConnection.onicecandidate = async event => {
    if (event.candidate) {
      console.log('Sending ICE candidate');
      await addDoc(callerCandidatesRef, event.candidate.toJSON());
    }
  };

  const offer = await peerConnection.createOffer();
  await peerConnection.setLocalDescription(offer);
  await setDoc(roomRef, { 
    offer: { type: offer.type, sdp: offer.sdp },
    createdAt: new Date().toISOString(),
    participants: []
  }, { merge: true });

  const unsubscribe = onSnapshot(roomRef, async snapshot => {
    const data = snapshot.data();
    if (!peerConnection.currentRemoteDescription && data?.answer) {
      console.log('Received answer, setting remote description');
      const answer = new RTCSessionDescription(data.answer);
      await peerConnection.setRemoteDescription(answer);
    }
  });

  const unsubscribeCandidates = onSnapshot(calleeCandidatesRef, snapshot => {
    snapshot.docChanges().forEach(change => {
      if (change.type === 'added') {
        console.log('Received ICE candidate from callee');
        const candidate = new RTCIceCandidate(change.doc.data());
        peerConnection.addIceCandidate(candidate);
      }
    });
  });

  return { peerConnection, localStream, remoteStream, unsubscribeCandidates, roomRef, callerCandidatesRef, calleeCandidatesRef };
}

export async function joinRoom(spaceId: string, roomId: string, localStream: MediaStream): Promise<RoomHandles> {
  const peerConnection = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  const remoteStream = new MediaStream();
  const roomRef = doc(db, `spaces/${spaceId}/rooms/${roomId}`);
  const callerCandidatesRef = collection(roomRef, 'callerCandidates');
  const calleeCandidatesRef = collection(roomRef, 'calleeCandidates');

  // Add error handling
  peerConnection.onconnectionstatechange = () => {
    console.log('Connection state:', peerConnection.connectionState);
  };

  peerConnection.oniceconnectionstatechange = () => {
    console.log('ICE connection state:', peerConnection.iceConnectionState);
  };

  localStream.getTracks().forEach(track => peerConnection.addTrack(track, localStream));
  peerConnection.ontrack = event => {
    console.log('Received remote track:', event.track.kind);
    event.streams[0].getTracks().forEach(track => remoteStream.addTrack(track));
  };

  peerConnection.onicecandidate = async event => {
    if (event.candidate) {
      console.log('Sending ICE candidate');
      await addDoc(calleeCandidatesRef, event.candidate.toJSON());
    }
  };

  const roomSnapshot = await getDoc(roomRef);
  const roomData = roomSnapshot.data();
  if (!roomData?.offer) {
    throw new Error('Room offer not found');
  }
  
  console.log('Setting remote description from offer');
  await peerConnection.setRemoteDescription(new RTCSessionDescription(roomData.offer));
  const answer = await peerConnection.createAnswer();
  await peerConnection.setLocalDescription(answer);
  await updateDoc(roomRef, { 
    answer: { type: answer.type, sdp: answer.sdp },
    lastActivity: new Date().toISOString()
  });

  const unsubscribeCandidates = onSnapshot(callerCandidatesRef, snapshot => {
    snapshot.docChanges().forEach(change => {
      if (change.type === 'added') {
        console.log('Received ICE candidate from caller');
        const candidate = new RTCIceCandidate(change.doc.data());
        peerConnection.addIceCandidate(candidate);
      }
    });
  });

  return { peerConnection, localStream, remoteStream, unsubscribeCandidates, roomRef, callerCandidatesRef, calleeCandidatesRef };
}

export async function hangUp(handles: RoomHandles) {
  try {
    console.log('Hanging up connection');
    handles.peerConnection.getSenders().forEach(sender => sender.track && sender.track.stop());
    handles.peerConnection.close();
  } catch (error) {
    console.error('Error hanging up:', error);
  }
  try {
    handles.unsubscribeCandidates && handles.unsubscribeCandidates();
  } catch (error) {
    console.error('Error unsubscribing from candidates:', error);
  }
}

// Multi-user WebRTC implementation
export async function createMultiUserRoom(spaceId: string, userId: string, localStream: MediaStream): Promise<MultiPeerConnection[]> {
  const connections: MultiPeerConnection[] = [];
  
  // Get all other participants in the space
  const spaceRef = doc(db, 'spaces', spaceId);
  const spaceSnap = await getDoc(spaceRef);
  const spaceData = spaceSnap.data();
  const participants = spaceData?.members || [];
  const otherParticipants = participants.filter((id: string) => id !== userId);
  
  console.log(`Creating connections with ${otherParticipants.length} participants`);
  
  for (const peerId of otherParticipants) {
    try {
      const connection = await createPeerConnection(spaceId, userId, peerId, localStream);
      connections.push(connection);
    } catch (error) {
      console.error(`Failed to create connection with ${peerId}:`, error);
    }
  }
  
  return connections;
}

export async function createPeerConnection(
  spaceId: string, 
  userId: string, 
  peerId: string, 
  localStream: MediaStream
): Promise<MultiPeerConnection> {
  const peerConnection = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  const remoteStream = new MediaStream();
  
  // Create a unique room for this peer-to-peer connection
  const roomId = [userId, peerId].sort().join('_');
  const roomRef = doc(db, `spaces/${spaceId}/rooms/${roomId}`);
  
  // Determine if we're the caller or callee
  const isCaller = userId < peerId;
  const callerCandidatesRef = collection(roomRef, 'callerCandidates');
  const calleeCandidatesRef = collection(roomRef, 'calleeCandidates');
  
  // Add error handling
  peerConnection.onconnectionstatechange = () => {
    console.log(`Connection with ${peerId} state:`, peerConnection.connectionState);
  };

  peerConnection.oniceconnectionstatechange = () => {
    console.log(`ICE connection with ${peerId} state:`, peerConnection.iceConnectionState);
  };

  // Add local tracks
  localStream.getTracks().forEach(track => peerConnection.addTrack(track, localStream));
  
  // Handle incoming tracks
  peerConnection.ontrack = event => {
    console.log(`Received track from ${peerId}:`, event.track.kind);
    event.streams[0].getTracks().forEach(track => remoteStream.addTrack(track));
  };

  // Handle ICE candidates
  peerConnection.onicecandidate = async event => {
    if (event.candidate) {
      console.log(`Sending ICE candidate to ${peerId}`);
      const candidatesRef = isCaller ? callerCandidatesRef : calleeCandidatesRef;
      await addDoc(candidatesRef, {
        ...event.candidate.toJSON(),
        from: userId,
        to: peerId,
        timestamp: new Date().toISOString()
      });
    }
  };

  if (isCaller) {
    // Create offer
    const offer = await peerConnection.createOffer();
    await peerConnection.setLocalDescription(offer);
    
    await setDoc(roomRef, { 
      offer: { type: offer.type, sdp: offer.sdp },
      caller: userId,
      callee: peerId,
      createdAt: new Date().toISOString()
    }, { merge: true });

    // Listen for answer
    const unsubscribe = onSnapshot(roomRef, async snapshot => {
      const data = snapshot.data();
      if (!peerConnection.currentRemoteDescription && data?.answer) {
        console.log(`Received answer from ${peerId}`);
        const answer = new RTCSessionDescription(data.answer);
        await peerConnection.setRemoteDescription(answer);
      }
    });

    // Listen for callee ICE candidates
    const unsubscribeCandidates = onSnapshot(calleeCandidatesRef, snapshot => {
      snapshot.docChanges().forEach(change => {
        if (change.type === 'added') {
          const candidateData = change.doc.data();
          if (candidateData.from === peerId && candidateData.to === userId) {
            console.log(`Received ICE candidate from ${peerId}`);
            const candidate = new RTCIceCandidate(candidateData);
            peerConnection.addIceCandidate(candidate);
          }
        }
      });
    });

    return {
      peerId,
      peerConnection,
      remoteStream,
      isConnected: false,
      unsubscribeCandidates: () => {
        unsubscribe();
        unsubscribeCandidates();
      }
    };
  } else {
    // Wait for offer and create answer (handle race where caller hasn't written offer yet)
    let roomData = (await getDoc(roomRef)).data();
    if (!roomData?.offer) {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          unsubscribe();
          reject(new Error(`Timed out waiting for offer from ${peerId}`));
        }, 15000);
        const unsubscribe = onSnapshot(roomRef, snap => {
          const data = snap.data();
          if (data?.offer) {
            clearTimeout(timeout);
            unsubscribe();
            roomData = data;
            resolve();
          }
        });
      });
    }

    console.log(`Setting remote description from ${peerId}`);
    await peerConnection.setRemoteDescription(new RTCSessionDescription(roomData!.offer));
    
    const answer = await peerConnection.createAnswer();
    await peerConnection.setLocalDescription(answer);
    
    await updateDoc(roomRef, { 
      answer: { type: answer.type, sdp: answer.sdp },
      lastActivity: new Date().toISOString()
    });

    // Listen for caller ICE candidates
    const unsubscribeCandidates = onSnapshot(callerCandidatesRef, snapshot => {
      snapshot.docChanges().forEach(change => {
        if (change.type === 'added') {
          const candidateData = change.doc.data();
          if (candidateData.from === peerId && candidateData.to === userId) {
            console.log(`Received ICE candidate from ${peerId}`);
            const candidate = new RTCIceCandidate(candidateData);
            peerConnection.addIceCandidate(candidate);
          }
        }
      });
    });

    return {
      peerId,
      peerConnection,
      remoteStream,
      isConnected: false,
      unsubscribeCandidates
    };
  }
}

export async function hangUpMultiUser(connections: MultiPeerConnection[]) {
  console.log(`Hanging up ${connections.length} connections`);
  for (const connection of connections) {
    try {
      connection.peerConnection.getSenders().forEach(sender => sender.track && sender.track.stop());
      connection.peerConnection.close();
      connection.unsubscribeCandidates && connection.unsubscribeCandidates();
    } catch (error) {
      console.error(`Error hanging up connection with ${connection.peerId}:`, error);
    }
  }
}


// Dynamically watch space members and manage peer connections accordingly
export function watchAndConnectPeers(
  spaceId: string,
  userId: string,
  localStream: MediaStream,
  onPeerStream: (peerId: string, stream: MediaStream) => void,
  onPeerLeft?: (peerId: string) => void
): PeerManager {
  const connectionsByPeerId = new Map<string, MultiPeerConnection>();

  const spaceRef = doc(db, 'spaces', spaceId);
  const unsubscribe = onSnapshot(spaceRef, async snapshot => {
    const data = snapshot.data();
    const members: string[] = data?.members || [];
    const others = members.filter(id => id !== userId);

    // Create connections for new peers
    for (const peerId of others) {
      if (!connectionsByPeerId.has(peerId)) {
        try {
          const conn = await createPeerConnection(spaceId, userId, peerId, localStream);
          connectionsByPeerId.set(peerId, conn);
          // Trigger whenever new remote tracks come in
          conn.peerConnection.ontrack = event => {
            event.streams[0].getTracks().forEach(track => conn.remoteStream.addTrack(track));
            onPeerStream(peerId, conn.remoteStream);
          };
        } catch (e) {
          console.error(`Failed to connect to ${peerId}:`, e);
        }
      }
    }

    // Remove connections for peers who left
    for (const [peerId, conn] of Array.from(connectionsByPeerId.entries())) {
      if (!others.includes(peerId)) {
        try {
          conn.peerConnection.getSenders().forEach(sender => sender.track && sender.track.stop());
          conn.peerConnection.close();
          conn.unsubscribeCandidates && conn.unsubscribeCandidates();
        } catch (e) {
          console.error(`Error closing connection for ${peerId}:`, e);
        }
        connectionsByPeerId.delete(peerId);
        onPeerLeft && onPeerLeft(peerId);
      }
    }
  });

  return {
    stop: () => {
      unsubscribe();
      hangUpMultiUser(Array.from(connectionsByPeerId.values()));
      connectionsByPeerId.clear();
    },  
    getConnections: () => Array.from(connectionsByPeerId.values()),
  };
}

