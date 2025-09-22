'use client';
import { useState, useEffect, useRef } from 'react';
import { Avatar } from './avatar';
import { useAuthState } from 'react-firebase-hooks/auth';
import { auth, db } from '@/lib/firebase';
import { Button } from '../ui/button';
import { Mic, MicOff, Video, VideoOff, PhoneOff, Users, CircleDot, Dot } from 'lucide-react';
import { useToast } from '@/hooks/use-toast';
import { Alert, AlertDescription, AlertTitle } from '../ui/alert';
import { Avatar as UiAvatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Card, CardContent } from '../ui/card';
import { cn } from '@/lib/utils';
import { doc, setDoc, onSnapshot, DocumentData, addDoc, collection, serverTimestamp, updateDoc, getDoc, arrayRemove, arrayUnion, query, where, getDocs } from 'firebase/firestore';
import officeMapData from '@/../map.json';
import { summarizeMeeting } from '@/ai/flows/summarize-meeting';
import { useRouter } from 'next/navigation';
import { createRoom, joinRoom, hangUp, startLocalMedia, RoomHandles, createMultiUserRoom, hangUpMultiUser, MultiPeerConnection, watchAndConnectPeers } from '@/lib/webrtc';
import { debugWebRTCConnection, logMediaStreamInfo, checkBrowserSupport } from '@/lib/webrtc-debug';

const GRID_SIZE = 32;
const STEP = GRID_SIZE;
const SHOW_MAP = false; // Hide background tile map

interface Participant {
    uid: string;
    name: string;
    photoURL?: string;
    phoneNumber?: string;
    status?: string;
    x?: number;
    y?: number;
    hiddenMeetings?: string[];
    isInCall?: boolean;
}

const isPositionValid = (pos: { x: number; y: number }) => {
    // Center of the avatar
    const avatarCenterX = pos.x + GRID_SIZE / 2;
    const avatarCenterY = pos.y + GRID_SIZE / 2;

    const tileX = Math.floor(avatarCenterX / GRID_SIZE);
    const tileY = Math.floor(avatarCenterY / GRID_SIZE);

    const layers: any[] = (officeMapData as any).layers || [];
    for (const layer of layers) {
        // Use a dedicated collision layer, e.g., named 'Tile Layer 8'
        if (layer.type === 'tilelayer' && layer.name === 'Tile Layer 8') { 
            const layerWidth: number = (layer.width as number) ?? 0;
            const layerHeight: number = (layer.height as number) ?? 0;
            const data: number[] = (layer.data as number[]) || [];

            if (layerWidth === 0 || layerHeight === 0 || data.length === 0) {
                // If layer metadata is missing, skip collision check
                continue;
            }

            if (tileX < 0 || tileY < 0 || tileX >= layerWidth || tileY >= layerHeight) {
                return false;
            }
            const tileIndex = tileY * layerWidth + tileX;
            if (tileIndex >= 0 && tileIndex < data.length) {
                const tileGid = data[tileIndex];
                if (tileGid !== 0) {
                    return false; // Collision detected
                }
            }
        }
    }
    return true; // No collision
};

function MapRenderer() {
    return null;
}

export function VirtualSpace({ participants: initialParticipants, spaceId }: { participants: Participant[], spaceId: string }) {
  const [user] = useAuthState(auth);
  const router = useRouter();
  const [position, setPosition] = useState({ x: GRID_SIZE * 10, y: GRID_SIZE * 10 });
  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const [liveParticipants, setLiveParticipants] = useState<Participant[]>(initialParticipants);
  const [allSpaceMembers, setAllSpaceMembers] = useState<Participant[]>([]);

  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStreams, setRemoteStreams] = useState<Map<string, MediaStream>>(new Map());
  const [hasCameraPermission, setHasCameraPermission] = useState<boolean | null>(null);
  const [isMicMuted, setIsMicMuted] = useState(false);
  const [isCameraOff, setIsCameraOff] = useState(false);
  const [isTogetherMode, setIsTogetherMode] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const [isInCall, setIsInCall] = useState(false);
  const roomHandlesRef = useRef<RoomHandles | null>(null);
  const multiUserConnectionsRef = useRef<MultiPeerConnection[]>([]);
  const stopPeerWatcherRef = useRef<null | (() => void)>(null);
  const { toast } = useToast();
  
  // Enhanced participant tracking - listen to all space members
  useEffect(() => {
    if (!spaceId) return;

    const fetchSpaceMembers = async () => {
      try {
        const spaceDoc = await getDoc(doc(db, 'spaces', spaceId));
        const spaceData = spaceDoc.data();
        if (spaceData?.members) {
          const memberPromises = spaceData.members.map(async (memberId: string) => {
            const userDoc = await getDoc(doc(db, 'users', memberId));
            if (userDoc.exists()) {
              return { uid: userDoc.id, ...userDoc.data() } as Participant;
            }
            return null;
          });
          
          const memberResults = await Promise.all(memberPromises);
          const validMembers = memberResults.filter(member => member !== null) as Participant[];
          setAllSpaceMembers(validMembers);
          setLiveParticipants(validMembers);
        }
      } catch (error) {
        console.error('Error fetching space members:', error);
      }
    };

    fetchSpaceMembers();
  }, [spaceId]);

  useEffect(() => {
    if (!spaceId || allSpaceMembers.length === 0) return;

    const unsubscribes = allSpaceMembers.map(member => {
        const userDocRef = doc(db, 'users', member.uid);
        return onSnapshot(userDocRef, (doc) => {
            if (doc.exists()) {
                const updatedParticipant = { uid: doc.id, ...doc.data() } as Participant;
                setLiveParticipants(prev => {
                    const index = prev.findIndex(part => part.uid === updatedParticipant.uid);
                    
                    // Check if this participant has left the current space
                    const hiddenMeetings = updatedParticipant.hiddenMeetings || [];
                    const hasLeftThisSpace = hiddenMeetings.includes(spaceId);
                    
                    if (hasLeftThisSpace) {
                        // Remove participant if they've left this space
                        return prev.filter(part => part.uid !== updatedParticipant.uid);
                    }
                    
                    if (index > -1) {
                        const newParticipants = [...prev];
                        newParticipants[index] = { ...newParticipants[index], ...updatedParticipant};
                        return newParticipants;
                    }
                    return [...prev, updatedParticipant];
                });
            }
        });
    });

    return () => unsubscribes.forEach(unsub => unsub());
  }, [allSpaceMembers, spaceId]);

  useEffect(() => {
    let stream: MediaStream;
    const initMedia = async () => {
      try {
        // Check browser support first
        const support = checkBrowserSupport();
        if (!support.WebRTC) {
          throw new Error('WebRTC not supported in this browser');
        }

        stream = await startLocalMedia({ video: true, audio: true });
        logMediaStreamInfo(stream, 'Local');
        setLocalStream(stream);
        setHasCameraPermission(true);
        if (videoRef.current) videoRef.current.srcObject = stream;
      } catch (error) {
        console.error('Error accessing camera:', error);
        setHasCameraPermission(false);
        toast({ variant: 'destructive', title: 'Camera Access Denied', description: 'Please enable camera and mic in browser settings.' });
      }
    };
    initMedia();
    return () => {
      if (stream) {
        stream.getTracks().forEach(track => track.stop());
      }
    }
  }, [toast]);

  // Cleanup WebRTC connections when component unmounts or space changes
  useEffect(() => {
    return () => {
      if (multiUserConnectionsRef.current.length > 0) {
        hangUpMultiUser(multiUserConnectionsRef.current);
      }
      if (roomHandlesRef.current) {
        hangUp(roomHandlesRef.current);
      }
    };
  }, [spaceId]);

  // Enhanced call management
  const startOrJoinCall = async () => {
    if (!localStream || !user) {
      toast({ variant: 'destructive', title: 'Media not ready' });
      return;
    }
    
    try {
      // Update user's call status in database
      await updateDoc(doc(db, 'users', user.uid), {
        isInCall: true,
        currentSpaceId: spaceId,
        lastUpdated: serverTimestamp(),
      });

      // Ensure membership before starting peer discovery
      const spaceDoc = await getDoc(doc(db, 'spaces', spaceId));
      const currentMembers: string[] = (spaceDoc.data()?.members || []) as string[];
      if (!currentMembers.includes(user.uid)) {
        await updateDoc(doc(db, 'spaces', spaceId), {
          members: arrayUnion(user.uid),
          lastActivity: new Date().toISOString(),
        });
      }

      console.log('Starting multi-user call for all space members:', currentMembers);
      
      // Clear existing remote streams
      setRemoteStreams(new Map());

      // Start dynamic peer watcher for ALL space members
      const manager = watchAndConnectPeers(
        spaceId,
        user.uid,
        localStream,
        (peerId, stream) => {
          console.log('Received remote stream from peer:', peerId);
          logMediaStreamInfo(stream, `Remote-${peerId}`);
          setRemoteStreams(prev => {
            const updated = new Map(prev);
            updated.set(peerId, stream);
            console.log('Updated remote streams count:', updated.size);
            return updated;
          });
        },
        (peerId) => {
          console.log('Removing remote stream for peer:', peerId);
          setRemoteStreams(prev => {
            const updated = new Map(prev);
            updated.delete(peerId);
            console.log('Updated remote streams count after removal:', updated.size);
            return updated;
          });
        }
      );
      
      stopPeerWatcherRef.current = manager.stop;
      multiUserConnectionsRef.current = manager.getConnections();

      setIsInCall(true);
      toast({ title: 'Call started', description: 'Connecting to all participants...' });
      
      // Debug: Log current participants
      console.log('Current participants in call:', liveParticipants.map(p => ({ uid: p.uid, name: p.name })));
      
    } catch (e: any) {
      console.error('Call failed:', e);
      toast({ variant: 'destructive', title: 'Call failed', description: e?.message || 'Unable to start call' });
    }
  };

  const endCall = async () => {
    try {
      console.log('Ending call');
      
      // Update user's call status in database
      if (user) {
        await updateDoc(doc(db, 'users', user.uid), {
          isInCall: false,
          currentSpaceId: null,
          lastUpdated: serverTimestamp(),
        });
      }

      if (stopPeerWatcherRef.current) {
        stopPeerWatcherRef.current();
        stopPeerWatcherRef.current = null;
      }
      if (roomHandlesRef.current) await hangUp(roomHandlesRef.current);
      if (multiUserConnectionsRef.current.length > 0) {
        await hangUpMultiUser(multiUserConnectionsRef.current);
        multiUserConnectionsRef.current = [];
      }
      setIsInCall(false);
      setRemoteStreams(new Map());
      toast({ title: 'Call ended', description: 'Video call has been terminated' });
    } catch (error) {
      console.error('Error ending call:', error);
    }
  };
  
  const updatePositionInDb = async (newPos: {x: number, y: number}) => {
    if (user) {
        const userDocRef = doc(db, 'users', user.uid);
        await setDoc(userDocRef, { x: newPos.x, y: newPos.y }, { merge: true });
    }
  }

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
        if (isTogetherMode) return;
        if (!containerRef.current) return;
      
      const mapWidth = officeMapData.width * GRID_SIZE;
      const mapHeight = officeMapData.height * GRID_SIZE;
      const avatarSize = 48;

      setPosition((prev) => {
        let newPos = {...prev};
        switch (e.key) {
          case 'ArrowUp':
            newPos.y = Math.max(0, prev.y - STEP);
            break;
          case 'ArrowDown':
            newPos.y = Math.min(mapHeight - avatarSize, prev.y + STEP);
            break;
          case 'ArrowLeft':
            newPos.x = Math.max(0, prev.x - STEP);
            break;
          case 'ArrowRight':
            newPos.x = Math.min(mapWidth - avatarSize, prev.x + STEP);
            break;
          default:
            return prev;
        }
        
        if ((newPos.x !== prev.x || newPos.y !== prev.y) && isPositionValid(newPos)) {
            updatePositionInDb(newPos);
            return newPos;
        }
        
        return prev;
      });
    };
    
    const currentRef = containerRef.current;
    currentRef?.focus();
    currentRef?.addEventListener('keydown', handleKeyDown);
    return () => {
      currentRef?.removeEventListener('keydown', handleKeyDown);
    };
  }, [isTogetherMode, user]);
  
  const startRecording = () => {
    if (!localStream) {
        toast({ variant: 'destructive', title: 'Media stream not available.' });
        return;
    }
    const audioChunks: Blob[] = [];
    mediaRecorderRef.current = new MediaRecorder(localStream);
    mediaRecorderRef.current.ondataavailable = (event) => {
      audioChunks.push(event.data);
    };
    mediaRecorderRef.current.onstop = async () => {
      const audioBlob = new Blob(audioChunks, { type: 'audio/wav' });
      const reader = new FileReader();
      reader.readAsDataURL(audioBlob);
      reader.onloadend = async () => {
        const base64Audio = reader.result as string;
        toast({ title: 'Recording stopped', description: 'Generating meeting summary...' });
        try {
            const result = await summarizeMeeting({ audioDataUri: base64Audio });
            const messagesCollection = collection(db, `spaces/${spaceId}/messages`);
            await addDoc(messagesCollection, {
                uid: 'ai-assistant',
                name: 'AI Assistant',
                isSummary: true,
                summary: result.summary,
                actionItems: result.actionItems,
                transcript: result.transcript,
                timestamp: serverTimestamp(),
            });
            toast({ title: 'Meeting Summary Ready', description: 'The summary has been posted to the chat.' });
        } catch (error: any) {
            toast({ variant: 'destructive', title: 'Summarization Failed', description: error.message });
        }
      };
    };
    mediaRecorderRef.current.start();
    setIsRecording(true);
    toast({ title: 'Recording Started', description: 'The meeting is now being recorded.' });
  };
  
  const stopRecording = () => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state === "recording") {
      mediaRecorderRef.current.stop();
    }
    setIsRecording(false);
  };
  
  const handleToggleRecording = () => {
    if (isRecording) {
      stopRecording();
    } else {
      startRecording();
    }
  };

  const handleToggleCamera = () => {
    if (localStream) {
        const videoTrack = localStream.getVideoTracks()[0];
        if (videoTrack) {
            videoTrack.enabled = !videoTrack.enabled;
            setIsCameraOff(!videoTrack.enabled);
        }
    }
  }

  const handleToggleMic = () => {
    if (localStream) {
        const audioTrack = localStream.getAudioTracks()[0];
        if (audioTrack) {
            audioTrack.enabled = !audioTrack.enabled;
            setIsMicMuted(!audioTrack.enabled);
        }
    }
  };

  const handleLeave = async () => {
    if (localStream) {
        localStream.getTracks().forEach(track => track.stop());
    }
    
    // End call before leaving
    if (isInCall) {
      await endCall();
    }
    
    // Remove user from the space and clean up their data
    if (user) {
      try {
        const userDocRef = doc(db, 'users', user.uid);
        const spaceDocRef = doc(db, 'spaces', spaceId);
        
        // Get current user data
        const userDocSnap = await getDoc(userDocRef);
        const userData = userDocSnap.data();
        
        // Remove from pendingSpaces
        const currentPendingSpaces = userData?.pendingSpaces || [];
        const updatedPendingSpaces = currentPendingSpaces.filter((p: any) => p?.spaceId !== spaceId);
        
        // Remove from hiddenMeetings
        const currentHiddenMeetings = userData?.hiddenMeetings || [];
        const updatedHiddenMeetings = currentHiddenMeetings.filter((hiddenSpaceId: string) => hiddenSpaceId !== spaceId);
        
        // Update user document
        await updateDoc(userDocRef, {
          pendingSpaces: updatedPendingSpaces,
          hiddenMeetings: updatedHiddenMeetings,
          isInCall: false,
          currentSpaceId: null,
          lastUpdated: serverTimestamp(),
        });
        
        // Remove user from space's members array
        await updateDoc(spaceDocRef, {
          members: arrayRemove(user.uid),
          lastActivity: new Date().toISOString(),
        });
      } catch (error) {
        console.error('Error leaving space:', error);
      }
    }
    
    router.push('/dashboard');
  }
  
  const player = liveParticipants.find(p => p.uid === user?.uid);
  const otherParticipants = liveParticipants.filter(p => p.uid !== user?.uid);

  return (
    <div
      ref={containerRef}
      className="relative h-full w-full overflow-auto bg-background focus:outline-none"
      tabIndex={0}
    >
        <div className="relative">
            {SHOW_MAP && <MapRenderer />}

            {isTogetherMode ? (
                <div className="absolute inset-0 flex flex-col items-center justify-center bg-background/80 backdrop-blur-sm p-8">
                    <h2 className="text-2xl font-bold mb-8">Together Mode</h2>
                    <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-6">
                        {liveParticipants.map(p => (
                            <Card key={p.uid} className="overflow-hidden shadow-lg">
                                <CardContent className="p-0 aspect-video flex items-center justify-center bg-muted">
                                <UiAvatar className="h-24 w-24 border-4 border-background">
                                    <AvatarImage src={p.photoURL} alt={p.name} />
                                    <AvatarFallback>{p.name?.charAt(0).toUpperCase()}</AvatarFallback>
                                </UiAvatar>
                                </CardContent>
                                <div className="p-2 text-center text-sm font-medium bg-background/80">
                                    {p.name} {p.uid === user?.uid && '(You)'}
                                </div>
                            </Card>
                        ))}
                    </div>
                </div>
            ) : (
                <>
                    {otherParticipants.map(p => (
                        p.phoneNumber ? (
                        <a key={p.uid} href={`tel:${p.phoneNumber}`} title={`Call ${p.name}`}>
                            <Avatar x={p.x || 0} y={p.y || 0} name={p.name} status={p.status} src={p.photoURL} />
                        </a>
                        ) : (
                        <Avatar key={p.uid} x={p.x || 0} y={p.y || 0} name={p.name} status={p.status} src={p.photoURL} />
                        )
                    ))}
                    {player && (
                        <Avatar
                            x={player.x || position.x}
                            y={player.y || position.y}
                            name={player.name}
                            isPlayer
                            src={player.photoURL}
                            status={player.status}
                        />
                    )}
                </>
            )}
        </div>

        <div className="absolute bottom-0 left-0 right-0 p-4 flex flex-col items-center">
            
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4 mb-4 w-full max-w-6xl">
              {/* Local video stream */}
              <div className={cn(
                  "relative w-full aspect-video transition-all duration-300 border-2",
                  isTogetherMode && "w-0 h-0 opacity-0",
                  isInCall ? "border-blue-500" : "border-gray-300"
              )}>
                  <video 
                      ref={videoRef} 
                      className="w-full h-full rounded-md bg-background object-cover" 
                      autoPlay 
                      playsInline
                      muted 
                      onLoadedMetadata={(e) => {
                        const el = e.currentTarget as HTMLVideoElement;
                        try { el.play().catch(() => {}); } catch {}
                      }}
                  />
                  {(isCameraOff || hasCameraPermission === false) && (
                      <div className="absolute inset-0 flex flex-col items-center justify-center bg-background rounded-md border">
                          <UiAvatar className="h-16 w-16">
                              <AvatarImage src={user?.photoURL} alt={user?.displayName || 'You'} />
                              <AvatarFallback>{user?.displayName?.charAt(0).toUpperCase() || 'Y'}</AvatarFallback>
                          </UiAvatar>
                          <span className="mt-2 text-sm text-muted-foreground">Camera is off</span>
                      </div>
                  )}
                  <div className="absolute bottom-2 left-2 bg-black/70 text-white text-xs px-2 py-1 rounded">
                    You {isInCall && '(In Call)'}
                  </div>
              </div>
              
              {/* Display remote streams for all other participants */}
              {liveParticipants
                .filter(p => p.uid !== user?.uid) // Exclude current user
                .map(participant => {
                  const stream = remoteStreams.get(participant.uid);
                  const hasStream = stream && stream.getVideoTracks().length > 0;
                  
                  return (
                    <div key={participant.uid} className={cn(
                      "relative w-full aspect-video transition-all duration-300 border-2",
                      isTogetherMode && "w-0 h-0 opacity-0",
                      hasStream ? "border-green-500" : "border-gray-300"
                    )}>
                      {hasStream ? (
                        <video 
                          className="w-full h-full rounded-md bg-background object-cover" 
                          autoPlay 
                          playsInline
                          ref={(videoElement) => {
                            if (videoElement && stream) {
                              videoElement.srcObject = stream;
                              videoElement.onloadedmetadata = () => {
                                try { 
                                  videoElement.play().catch(console.error); 
                                } catch (e) {
                                  console.error('Error playing video:', e);
                                }
                              };
                            }
                          }}
                        />
                      ) : (
                        <div className="absolute inset-0 flex flex-col items-center justify-center bg-background rounded-md border">
                          <UiAvatar className="h-16 w-16">
                            <AvatarImage src={participant.photoURL} alt={participant.name} />
                            <AvatarFallback>{participant.name?.charAt(0).toUpperCase()}</AvatarFallback>
                          </UiAvatar>
                          <span className="mt-2 text-sm text-muted-foreground">
                            {isInCall ? 'Connecting...' : 'Not in call'}
                          </span>
                        </div>
                      )}
                      <div className="absolute bottom-2 left-2 bg-black/70 text-white text-xs px-2 py-1 rounded">
                        {participant.name} {hasStream ? '(Connected)' : '(Waiting)'}
                      </div>
                    </div>
                  );
                })}
              
              {/* Show message when no other participants */}
              {liveParticipants.filter(p => p.uid !== user?.uid).length === 0 && (
                <div className={cn(
                  "relative w-full aspect-video transition-all duration-300",
                  isTogetherMode && "w-0 h-0 opacity-0"
                )}>
                  <div className="absolute inset-0 flex flex-col items-center justify-center bg-background rounded-md border border-dashed">
                    <Users className="h-8 w-8 text-muted-foreground" />
                    <span className="mt-2 text-sm text-muted-foreground">No other participants</span>
                  </div>
                </div>
              )}
            </div>

            {hasCameraPermission === false && (
                <Alert variant="destructive" className="max-w-md mb-4">
                    <AlertTitle>Camera Access Required</AlertTitle>
                    <AlertDescription>
                        Please allow camera and microphone access in your browser settings to join the meeting.
                    </AlertDescription>
                </Alert>
            )}

            <div className="flex items-center gap-4 rounded-full bg-background/80 p-3 shadow-lg backdrop-blur-sm">
                {!isInCall ? (
                  <Button variant="default" className="rounded-full h-12" onClick={startOrJoinCall}>
                    Start Call ({liveParticipants.length} participants)
                  </Button>
                ) : (
                  <Button variant="destructive" size="icon" className="rounded-full h-12 w-12" onClick={endCall}>
                    <PhoneOff />
                  </Button>
                )}
                <Button variant={isMicMuted ? "destructive" : "outline"} size="icon" className="rounded-full h-12 w-12" onClick={handleToggleMic}>
                    {isMicMuted ? <MicOff /> : <Mic />}
                </Button>
                <Button variant={isCameraOff ? "destructive" : "outline"} size="icon" className="rounded-full h-12 w-12" onClick={handleToggleCamera}>
                    {isCameraOff ? <VideoOff /> : <Video />}
                </Button>
                <Button variant={isTogetherMode ? "secondary" : "outline"} size="icon" className="rounded-full h-12 w-12" onClick={() => setIsTogetherMode(!isTogetherMode)}>
                    <Users />
                </Button>
                <Button variant={isRecording ? "destructive" : "outline"} size="icon" className="rounded-full h-12 w-12" onClick={handleToggleRecording}>
                    {isRecording ? <Dot className="animate-pulse" /> : <CircleDot />}
                </Button>
                <Button variant="outline" className="rounded-full h-12" onClick={handleLeave}>
                    Leave Meeting
                </Button>
            </div>
            
            {/* Debug info */}
            {process.env.NODE_ENV === 'development' && (
              <div className="mt-4 text-xs text-muted-foreground text-center">
                Debug: {liveParticipants.length} participants, {remoteStreams.size} remote streams, {isInCall ? 'In call' : 'Not in call'}
              </div>
            )}
        </div>
    </div>
  );
}