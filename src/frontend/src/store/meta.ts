/**
 * Project metadata store — fetched once from GET /api/v1/meta. The project name
 * is env-driven (PROJECT_NAME) so each subdivision sees its own name in the
 * sidebar/login without a rebuild. project_id is sent on outbound API calls
 * (handled server-side via X-Project-Id).
 */
import { create } from 'zustand';
import api from '../api/client';

interface MetaState {
  projectName: string;
  projectId: string;
  loaded: boolean;
  load: () => Promise<void>;
}

export const useMeta = create<MetaState>((set) => ({
  projectName: 'MSS',
  projectId: 'mss-default',
  loaded: false,
  load: async () => {
    try {
      const r = await api.get<{ project_name: string; project_id: string }>('/meta');
      set({ projectName: r.data.project_name, projectId: r.data.project_id, loaded: true });
    } catch {
      set({ loaded: true }); // keep defaults on error
    }
  },
}));
