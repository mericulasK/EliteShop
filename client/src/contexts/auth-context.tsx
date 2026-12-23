import * as React from 'react';
import type { SafeUser } from '@shared/schema';
import { queryClient } from '@/lib/queryClient';

const { createContext, useContext, useState, useEffect } = React;

export interface User {
  id: number;
  firstName: string;
  lastName: string;
  email: string;
  username: string;
  phoneNumber?: string;
  avatar?: string;
  role: string;
  companyName?: string;
  companyLogo?: string;
  isSellerApproved: boolean;
  createdAt: string;
}

interface AuthContextType {
  user: User | null;
  isAuthenticated: boolean;
  isAdmin: boolean;
  isSeller: boolean;
  isCustomer: boolean;
  login: (email: string, password: string) => Promise<User>;
  register: (data: RegisterData) => Promise<User>;
  logout: () => Promise<void>;
  updateProfile: (data: UpdateProfileData) => Promise<User>;
  loading: boolean;
}

export interface RegisterData {
  firstName: string;
  lastName: string;
  email: string;
  username: string;
  password: string;
  phoneNumber?: string;
  role: string;
  companyName?: string;
  companyLogo?: string;
}

export interface UpdateProfileData {
  firstName?: string;
  lastName?: string;
  phoneNumber?: string;
  avatar?: string;
  companyName?: string;
  companyLogo?: string;
}

// The server knows who is signed in; the browser only holds an HttpOnly session cookie
function toUser(user: SafeUser): User {
  return {
    id: user.id,
    firstName: user.firstName,
    lastName: user.lastName,
    email: user.email,
    username: user.username,
    phoneNumber: user.phone ?? undefined,
    avatar: user.profileImage ?? undefined,
    role: user.role,
    companyName: user.companyName ?? undefined,
    companyLogo: user.companyLogo ?? undefined,
    isSellerApproved: !!user.isApproved,
    createdAt: String(user.createdAt ?? ''),
  };
}

async function sendJson(method: 'POST' | 'PUT', url: string, body: unknown, fallbackMessage: string) {
  const response = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.message || fallbackMessage);
  return data;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};

export const AuthProvider = ({ children }: { children: React.ReactNode }) => {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);

  const isAuthenticated = !!user;
  const isAdmin = user?.role === 'admin';
  const isSeller = user?.role === 'seller';
  const isCustomer = user?.role === 'customer';

  useEffect(() => {
    // Left over from the old browser-only sign-in
    localStorage.removeItem('auth_token');
    localStorage.removeItem('auth_user');

    const controller = new AbortController();
    fetch('/api/auth/me', { signal: controller.signal })
      .then(async (response) => {
        if (response.ok) setUser(toUser((await response.json()).user));
        setLoading(false);
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        console.error('Session check error:', error);
        setLoading(false);
      });
    return () => controller.abort();
  }, []);

  const login = async (email: string, password: string): Promise<User> => {
    const data = await sendJson('POST', '/api/auth/login', { email, password }, 'Login failed');
    const signedIn = toUser(data.user);
    setUser(signedIn);
    return signedIn;
  };

  const register = async (input: RegisterData): Promise<User> => {
    const data = await sendJson('POST', '/api/auth/register', input, 'Registration failed');
    const signedIn = toUser(data.user);
    setUser(signedIn);
    return signedIn;
  };

  const logout = async () => {
    await sendJson('POST', '/api/auth/logout', {}, 'Logout failed');
    setUser(null);
    // Do not show the previous user's data to the next one
    await queryClient.resetQueries();
  };

  const updateProfile = async ({ phoneNumber, avatar, ...input }: UpdateProfileData): Promise<User> => {
    if (!user) {
      throw new Error('No user logged in');
    }
    const data = await sendJson(
      'PUT',
      `/api/customer/profile/${user.id}`,
      { ...input, phone: phoneNumber, profileImage: avatar },
      'Profile update failed',
    );
    const updatedUser = toUser(data);
    setUser(updatedUser);
    return updatedUser;
  };

  const value: AuthContextType = {
    user,
    isAuthenticated,
    isAdmin,
    isSeller,
    isCustomer,
    login,
    register,
    logout,
    updateProfile,
    loading,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};
